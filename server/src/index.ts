// @ts-nocheck
import express, { Request, Response } from 'express';
import cors from 'cors';
import { PrismaClient } from '@prisma/client';
import { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';

const app = express();
const PORT = process.env.PORT || 3001;
const prisma = new PrismaClient();

// In-memory user store for authentication
const users: Record<string, { password: string; organization: string; role: string }> = {
  admin: {
    password: 'admin123',
    organization: 'default',
    role: 'admin',
  },
  user: {
    password: 'user123',
    organization: 'default',
    role: 'user',
  },
}

// User payload type stored in JWT
type JwtUser = { userId: string; username: string; organization: string; role: string }

// Middleware to authenticate JWT
function authenticateToken(req: Request, res: Response, next: Function): void {
  const authHeader = req.headers['authorization']
  const token = authHeader && authHeader.split(' ')[1]

  if (!token) {
    res.status(401).json({ error: 'Access denied. No token provided.' })
    return
  }

  jwt.verify(token, process.env.JWT_SECRET || 'prism-workbench-secret', (err: any, user: any) => {
    if (err) {
      res.status(403).json({ error: 'Invalid or expired token.' })
      return
    }
    ;(req as any).user = user as JwtUser
    next()
  })
}

// Authorization middleware: check user has one of the required roles
function authorizeRoles(allowedRoles: string[]) {
  return (req: Request, res: Response, next: Function): void => {
    const user = (req as any).user as JwtUser
    if (!user || !allowedRoles.includes(user.role)) {
      res.status(403).json({ error: 'Forbidden: insufficient permissions.' })
      return
    }
    next()
  }
}

// CORS and body parsing - must be before routes
app.use(cors());
app.use(express.json());

// Login endpoint - issues JWT on successful auth
app.post('/api/login', (req: Request, res: Response) => {
  const { username, password } = req.body

  const user = users[username]
  if (!user || user.password !== password) {
    res.status(401).json({ error: 'Invalid credentials.' })
    return
  }

  const token = jwt.sign(
    {
      userId: username,
      username,
      organization: user.organization,
      role: user.role,
    },
    process.env.JWT_SECRET || 'prism-workbench-secret',
    { expiresIn: '1h' }
  )

  res.json({ token })


// Agent heartbeat endpoint - broadcasts agent status to connected WebSocket clients
app.post('/api/heartbeat', authenticateToken, async (req: Request, res: Response) => {
  const { agentId, organization, status } = req.body
  if (!agentId || !organization) {
    res.status(400).json({ error: 'agentId and organization are required.' })
    return
  }
  // Broadcast agent status to all connected WebSocket clients
  broadcastAgentStatus(agentId, organization, status)
  res.json({ status: 'ok', message: 'Agent status broadcasted.' })
})


// Protected API routes - require authentication
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), user: (req as any).user })
})

// Agents routes with role-based access
// GET /api/agents - any authenticated user can view agents in their org
app.get('/api/agents', authenticateToken, async (req: Request, res: Response) => {
  if (!((req as any).user)) {
    res.status(401).json({ error: 'Authentication required.' })
    return
  }
  const agents = await prisma.agent.findMany({
    where: { organization: ((req as any).user as JwtUser).organization }
  })
  res.json(agents)
})

// POST /api/agents - admin only
app.post('/api/agents', authenticateToken, authorizeRoles(['admin']), async (req: Request, res: Response) => {
  const body: any = req.body
  const agent = await prisma.agent.create({
    data: { name: body.name, role: body.role, status: body.status || 'idle', organization: ((req as any).user as JwtUser).organization }
  })
  res.status(201).json(agent)
})

// GET /api/tasks - any authenticated user can view tasks in their org
app.get('/api/tasks', authenticateToken, async (req: Request, res: Response) => {
  if (!((req as any).user)) {
    res.status(401).json({ error: 'Authentication required.' })
    return
  }
  const tasks = await prisma.task.findMany({
    include: { agent: true },
    where: { organization: ((req as any).user as JwtUser).organization }
  })
  res.json(tasks)
})

// POST /api/tasks - admin only
app.post('/api/tasks', authenticateToken, authorizeRoles(['admin']), async (req: Request, res: Response) => {
  const body: any = req.body
  const task = await prisma.task.create({
    data: { title: body.title, description: body.description, status: body.status || 'pending', assigneeId: body.assigneeId, organization: ((req as any).user as JwtUser).organization }
  })
  res.status(201).json(task)
})

// Route: PATCH /api/tasks/:id - admin only
app.patch('/api/tasks/:id', authenticateToken, authorizeRoles(['admin']), async (req: Request, res: Response) => {
  const body: any = req.body
  const task = await prisma.task.update({
    where: { id: req.params.id },
    data: { status: body.status }
  })
  res.json(task)
})

// Health check (duplicate - keep for reference)
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), user: req.user })
})

// WebSocket upgrade handler
app.use('/ws', (req, res, next) => {
  wss.handleUpgrade(req, req.socket, buffer => {
    res.socket.detach();
    wss.emit('connection', res.socket);
  });
});

// Start server FIRST, then initialize WebSocket
const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`)
})

// WebSocket server for real-time agent heartbeat updates
const wss = new WebSocketServer({ noServer: });

// Store connected clients and their agent status
const clients = new Map<WebSocket, { agentId: string; organization: string; status: string }>();

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

// Broadcast heartbeat to all connected clients
function broadcastAgentStatus(agentId: string, organization: string, status: string | undefined) {
  const message = JSON.stringify({
    type: 'agent_status',
    agentId,
    organization,
    status: status || 'idle',
    timestamp: new Date().toISOString()
  });
  for (const clientWs of clients) {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(message);
    }
  }
}

// Handle WebSocket connection tracking
wss.on('connection', (ws: WebSocket, request: any) => {
  // Track client organization from request if available
  const org = request?.headers?.['x-organization'] || 'default';
  clients.set(ws, { agentId: '', organization: org, status: 'idle' });

  ws.on('message', (message: WebSocket.RawData) => {
    try {
      const data = JSON.parse(message.toString());
      if (data.type === 'heartbeat' && data.agentId) {
        // Update client's agent info and broadcast new status
        clients.set(ws, { agentId: data.agentId, organization: data.organization, status: data.status || 'idle' });
        // Broadcast agent status to all other clients
        for (const [clientWs] of clients) {
          if (clientWs !== ws && clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({
              type: 'agent_status',
              agentId: data.agentId,
              organization: data.organization,
              status: data.status || 'idle',
              timestamp: new Date().toISOString()
            }));
          }
        }
      }
    } catch (e) {
      // Ignore malformed messages
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
  });
});
