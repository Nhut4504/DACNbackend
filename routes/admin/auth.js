// backend/routes/admin/auth.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const prisma = require('../../config/prisma');

const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key123456';

// Admin login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const isAdmin = user.role === 'admin' || user.email === 'admin@gmail.com';
    if (!isAdmin) {
      return res.status(401).json({ message: 'Unauthorized - Admin access only' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const token = jwt.sign(
      {
        id: user.id,
        role: user.role,
        isAdmin: true
      },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginDate: new Date() }
    });

    res.json({
      _id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      token,
      isAdmin: true
    });
  } catch (error) {
    console.error('Admin login error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get current admin info
router.get('/me', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await prisma.user.findUnique({ where: { id: String(decoded.id) } });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const isAdmin = user.role === 'admin' || user.email === 'admin@gmail.com';
    if (!isAdmin) {
      return res.status(401).json({ message: 'Unauthorized - Admin access only' });
    }

    res.json({
      _id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      isAdmin: true
    });
  } catch (error) {
    console.error('Get admin info error:', error);
    res.status(401).json({ message: 'Invalid or expired token' });
  }
});

// Change admin password
router.post('/change-password', async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const token = req.headers.authorization?.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await prisma.user.findUnique({ where: { id: String(decoded.id) } });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const isAdmin = user.role === 'admin' || user.email === 'admin@gmail.com';
    if (!isAdmin) {
      return res.status(401).json({ message: 'Unauthorized - Admin access only' });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Current password is incorrect' });
    }

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ message: 'New password must be at least 6 characters' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword }
    });

    res.json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Create new admin (only super admin can do this)
router.post('/create', async (req, res) => {
  try {
    const { name, email, password, phone, address } = req.body;
    const token = req.headers.authorization?.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    const requestingAdmin = await prisma.user.findUnique({ where: { id: String(decoded.id) } });

    if (!requestingAdmin) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (requestingAdmin.email !== 'admin@gmail.com') {
      return res.status(403).json({ message: 'Only super admin can create new admin accounts' });
    }

    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      return res.status(400).json({ message: 'Email already exists' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const newAdmin = await prisma.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        phone: phone || '0000000000',
        address: address || 'Admin Office',
        role: 'admin'
      }
    });

    res.status(201).json({
      message: 'Admin account created successfully',
      admin: {
        _id: newAdmin.id,
        name: newAdmin.name,
        email: newAdmin.email,
        role: newAdmin.role
      }
    });
  } catch (error) {
    console.error('Create admin error:', error);
    res.status(500).json({ message: error.message });
  }
});

// List all admins (only super admin can see this)
router.get('/list', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    const requestingAdmin = await prisma.user.findUnique({ where: { id: String(decoded.id) } });

    if (!requestingAdmin) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (requestingAdmin.email !== 'admin@gmail.com') {
      return res.status(403).json({ message: 'Only super admin can view admin list' });
    }

    const rawAdmins = await prisma.user.findMany({
      where: { role: 'admin' },
      select: { id: true, name: true, email: true, createdAt: true, lastLoginDate: true },
      orderBy: { createdAt: 'desc' }
    });

    const admins = rawAdmins.map(a => ({
      _id: a.id,
      name: a.name,
      email: a.email,
      createdAt: a.createdAt,
      analytics: { lastLoginDate: a.lastLoginDate }
    }));

    res.json({ admins, total: admins.length });
  } catch (error) {
    console.error('List admins error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Remove admin privileges (only super admin can do this)
router.delete('/:id', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    const requestingAdmin = await prisma.user.findUnique({ where: { id: String(decoded.id) } });

    if (!requestingAdmin) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (requestingAdmin.email !== 'admin@gmail.com') {
      return res.status(403).json({ message: 'Only super admin can remove admin privileges' });
    }

    const targetAdmin = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!targetAdmin) {
      return res.status(404).json({ message: 'Admin not found' });
    }

    if (targetAdmin.email === 'admin@gmail.com') {
      return res.status(403).json({ message: 'Cannot remove super admin privileges' });
    }

    const updated = await prisma.user.update({
      where: { id: targetAdmin.id },
      data: { role: 'user' }
    });

    res.json({
      message: 'Admin privileges removed successfully',
      user: {
        _id: updated.id,
        name: updated.name,
        email: updated.email,
        role: updated.role
      }
    });
  } catch (error) {
    console.error('Remove admin error:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;