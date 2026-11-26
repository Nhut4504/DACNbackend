// backend/server.js
require('dotenv').config();

console.log('Environment check at startup:');
console.log('- NODE_ENV:', process.env.NODE_ENV || 'development');
console.log('- PORT:', process.env.PORT || 5000);
console.log('- GEMINI_API_KEY:', process.env.GEMINI_API_KEY ? 'Loaded' : 'Missing');

const express = require('express');
const prisma = require('./config/prisma');
const cors = require('cors');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');

// Logic AI Embeddings
const { initializeProductEmbeddings } = require('./scripts/computerProductsEmbeddings');

// Import middleware
const { enhancedActivityTracking } = require('./middleware/enhancedActivityTracking');
const { protect } = require('./middleware/auth');

// Import client routes
const authRoutes = require('./routes/auth');
const productRoutes = require('./routes/products');
const cartRoutes = require('./routes/cart');
const orderRoutes = require('./routes/orders');
const reviewRoutes = require('./routes/reviews');
const recommendationRoutes = require('./routes/recommendations');
const userRoutes = require('./routes/users');
const chatRoutes = require('./routes/chat');
const flashSaleRoutes = require('./routes/flashSales');
const imageSearchRoutes = require('./routes/imageSearch');
const chatbotRoutes = require('./routes/chatbot');

// Import admin routes
const adminAuthRoutes = require('./routes/admin/auth');
const adminDashboardRoutes = require('./routes/admin/dashboard');
const adminProductRoutes = require('./routes/admin/products');
const adminOrderRoutes = require('./routes/admin/orders');
const adminUserRoutes = require('./routes/admin/users');
const adminReviewRoutes = require('./routes/admin/reviews');
const adminNotificationRoutes = require('./routes/admin/notifications');
const adminRecommendationRoutes = require('./routes/admin/recommendations');
const adminVoucherRoutes = require('./routes/admin/vouchers');
const adminFlashSaleRoutes = require('./routes/admin/flashSales');

const app = express();
const server = http.createServer(app);

// Cấu hình CORS động: cho phép localhost, Cloudflare Tunnel (*.trycloudflare.com) và domain trong .env
const extraOrigins = [process.env.CLIENT_URL, process.env.ADMIN_URL].filter(Boolean);

const iotRoutes = require('./routes/iot');


const corsOriginCheck = (origin, callback) => {
  if (
    !origin ||
    origin.startsWith('http://localhost:') ||
    origin.startsWith('http://127.0.0.1:') ||
    origin.endsWith('.trycloudflare.com') ||
    extraOrigins.includes(origin)
  ) {
    return callback(null, true);
  }
  return callback(new Error(`CORS blocked origin: ${origin}`));
};

const io = socketIo(server, {
  cors: {
    origin: corsOriginCheck,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    credentials: true
  }
});

// In-memory cache of last known shipper locations per order
const lastShipperLocations = {};

// Middleware - CORS configuration
app.use(
  cors({
    origin: corsOriginCheck,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.use('/uploads', (req, res, next) => {
  console.log('Static file requested:', req.url);
  next();
});

// Attach io to req for use in routes
app.use((req, res, next) => {
  req.io = io;
  next();
});

// Connect to SQL Server via Prisma
prisma
  .$connect()
  .then(async () => {
    console.log('✅ Connected to SQL Server via Prisma');
    console.log('Static files served from:', path.join(__dirname, 'uploads'));

    // Khởi tạo dữ liệu Vector Embeddings cho tìm kiếm hình ảnh
    await initializeProductEmbeddings();
  })
  .catch(err => console.error('❌ SQL Server connection error:', err));

// Apply activity tracking middleware to specific routes
app.use('/api/cart', protect, enhancedActivityTracking);
app.use('/api/orders', protect, enhancedActivityTracking);
app.use('/api/products', enhancedActivityTracking);
app.use('/api/users', protect, enhancedActivityTracking);
app.use('/api/recommendations', enhancedActivityTracking);

// Client Routes
app.use('/api/auth', authRoutes);
app.use('/api/products', productRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/v1/orders', orderRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/recommendations', recommendationRoutes);
app.use('/api/users', userRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/flash-sales', flashSaleRoutes);
app.use('/api/image-search', imageSearchRoutes);
app.use('/api/chatbot', chatbotRoutes);

// Admin Routes
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/admin/dashboard', adminDashboardRoutes);
app.use('/api/admin/products', adminProductRoutes);
app.use('/api/admin/orders', adminOrderRoutes);
app.use('/api/admin/users', adminUserRoutes);
app.use('/api/admin/reviews', adminReviewRoutes);
app.use('/api/admin/notifications', adminNotificationRoutes);
app.use('/api/admin/recommendations', adminRecommendationRoutes);
app.use('/api/admin/vouchers', adminVoucherRoutes);
app.use('/api/admin/flash-sales', adminFlashSaleRoutes);

app.use('/api/iot', iotRoutes);

// Socket.IO connection handling
io.on('connection', socket => {
  console.log('New client connected:', socket.id);

  socket.on('joinChat', userId => {
    socket.join(`user-${userId}`);
    socket.join('chat-room');
    console.log(`User ${userId} joined chat room`);
  });

  socket.on('joinAdminRoom', () => {
    socket.join('admin-room');
    console.log('Admin joined admin room');
  });

  socket.on('joinConversation', conversationId => {
    socket.join(`conversation-${conversationId}`);
    console.log(`Socket joined conversation: ${conversationId}`);
  });

  socket.on('joinOrder', orderId => {
    if (!orderId) return;
    socket.join(`order-${orderId}`);
    console.log(`Socket ${socket.id} joined order room order-${orderId}`);

    try {
      const last = lastShipperLocations[orderId];
      if (last) {
        socket.emit('shipperLocation', last);
        console.log(`Sent cached shipperLocation to ${socket.id} for order-${orderId}:`, last);
      }
    } catch (e) {}
  });

  socket.on('shipperLocation', payload => {
    try {
      const { orderId, lat, lng, heading } = payload || {};
      if (!orderId || typeof lat !== 'number' || typeof lng !== 'number') return;

      const payloadToSend = {
        orderId,
        lat,
        lng,
        heading: heading || 0,
        ts: Date.now()
      };

      try {
        lastShipperLocations[orderId] = payloadToSend;
      } catch (e) {}

      console.log(`Received shipperLocation for order-${orderId}:`, payloadToSend);
      io.to(`order-${orderId}`).emit('shipperLocation', payloadToSend);
    } catch (err) {
      console.error('Error handling shipperLocation event:', err);
    }
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
});

// 404 handler for images
app.use((req, res, next) => {
  if (req.url.startsWith('/uploads')) {
    console.log('404 - Image not found:', req.url);
    res.status(404).sendFile(path.join(__dirname, 'public', 'placeholder-image.png'));
  } else {
    next();
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Error:', err.stack);
  res.status(err.status || 500).json({
    message: err.message || 'Something went wrong!',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`Frontend URL: http://localhost:3000`);
  console.log(`Static files: http://localhost:${PORT}/uploads/`);
});