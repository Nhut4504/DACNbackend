// backend/middleware/enhancedActivityTracking.js
const prisma = require('../config/prisma');

const enhancedActivityTracking = async (req, res, next) => {
  const userId = req.user?.id || req.user?._id;

  if (userId) {
    try {
      const meaningfulRoutes = [
        '/cart',
        '/orders',
        '/products',
        '/users/wishlist',
        '/users/view-history',
        '/recommendations',
        '/admin/recommendations'
      ];

      const shouldTrack = meaningfulRoutes.some(route => req.path.includes(route));

      if (shouldTrack && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        prisma.user
          .update({
            where: { id: String(userId) },
            data: {
              lastActivityDate: new Date(),
              lastLoginDate: new Date()
            }
          })
          .catch(err => {
            console.error('Failed to update user activity:', err);
          });
      }
    } catch (error) {
      console.error('Activity tracking error:', error);
    }
  }

  next();
};

module.exports = { enhancedActivityTracking };