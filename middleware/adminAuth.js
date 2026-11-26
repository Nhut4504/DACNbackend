// backend/middleware/adminAuth.js
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const { formatUser } = require('../utils/prismaFormatters');

async function logAdminActivity(req, userId, method, url) {
  try {
    await prisma.adminLog.create({
      data: {
        adminId: userId,
        action: method,
        endpoint: url,
        timestamp: new Date(),
        ip: req.ip || req.connection?.remoteAddress || null
      }
    });
  } catch (error) {
    console.error('Admin activity logging error:', error.message);
  }
}

const adminAuth = async (req, res, next) => {
  try {
    let token = null;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }
    if (!token && req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (!token) {
      return res.status(401).json({ success: false, message: 'Access denied. No token provided.' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key123456');
    const userId = decoded.id || decoded.userId;

    const user = await prisma.user.findUnique({ where: { id: String(userId) } });
    if (!user) {
      return res.status(401).json({ success: false, message: 'User not found' });
    }
    if (user.isActive === false) {
      return res.status(401).json({ success: false, message: 'Account has been deactivated' });
    }

    const isAdmin = user.role === 'admin' || user.email === 'admin@gmail.com';
    if (!isAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Admin privileges required.',
        requiredRole: 'admin',
        currentRole: user.role
      });
    }

    req.user = formatUser(user);
    req.userId = user.id;
    req.isAdmin = true;

    logAdminActivity(req, user.id, req.method, req.originalUrl);
    next();
  } catch (error) {
    console.error('Admin auth error:', error);
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, message: 'Token has expired', expired: true });
    }
    res.status(401).json({ success: false, message: 'Authentication failed' });
  }
};

const requirePermission = (permission) => {
  return async (req, res, next) => {
    if (!req.user || !req.isAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Admin privileges required.'
      });
    }
    next();
  };
};

const protectAdmin = adminAuth;

module.exports = {
  adminAuth,
  requirePermission,
  protectAdmin
};