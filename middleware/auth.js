// backend/middleware/auth.js
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const { formatUser } = require('../utils/prismaFormatters');

const protect = async (req, res, next) => {
  try {
    let token = null;

    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }
    if (!token && req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Not authorized, no token provided'
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key123456');
    const userId = decoded.id || decoded.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid token structure'
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: String(userId) }
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'User not found or has been deleted'
      });
    }

    if (user.isActive === false) {
      return res.status(401).json({
        success: false,
        message: 'Account has been deactivated'
      });
    }

    const formattedUser = formatUser(user);
    req.user = formattedUser;
    req.userId = user.id;

    // Cập nhật lần hoạt động cuối (không chặn request)
    prisma.user
      .update({
        where: { id: user.id },
        data: { lastLoginDate: new Date() }
      })
      .catch(err => console.error('Error updating last activity:', err.message));

    next();
  } catch (error) {
    console.error('Auth middleware error:', error);
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ success: false, message: 'Invalid token' });
    }
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, message: 'Token has expired', expired: true });
    }
    res.status(401).json({ success: false, message: 'Authentication failed' });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    let token = null;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (token) {
      const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key123456');
      const userId = decoded.id || decoded.userId;
      if (userId) {
        const user = await prisma.user.findUnique({ where: { id: String(userId) } });
        if (user && user.isActive !== false) {
          req.user = formatUser(user);
          req.userId = user.id;
        }
      }
    }
    next();
  } catch (error) {
    next();
  }
};

const authorizeRoles = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Quyền hạn (${req.user.role}) không được phép truy cập.`
      });
    }
    next();
  };
};

module.exports = {
  protect,
  isAuthenticatedUser: protect,
  authorizeRoles,
  optionalAuth
};