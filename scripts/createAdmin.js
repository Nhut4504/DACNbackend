// backend/scripts/createAdmin.js
// Usage: node scripts/createAdmin.js
require('dotenv').config();
const bcrypt = require('bcryptjs');
const prisma = require('../config/prisma');

async function createAdmin() {
  try {
    await prisma.$connect();

    const email = (process.env.ADMIN_EMAIL || process.argv[2] || 'admin@gmail.com')
      .toLowerCase()
      .trim();
    const password = process.env.ADMIN_PASSWORD || process.argv[3] || 'admin123';
    const name = process.env.ADMIN_NAME || 'Administrator';

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const existingAdmin = await prisma.user.findUnique({ where: { email } });

    if (existingAdmin) {
      console.log('Admin user already exists. Updating password and role...');
      await prisma.user.update({
        where: { id: existingAdmin.id },
        data: {
          password: hashedPassword,
          role: 'admin',
          name: existingAdmin.name || name
        }
      });
      console.log(`Updated admin user: ${email}`);
    } else {
      await prisma.user.create({
        data: {
          name,
          email,
          password: hashedPassword,
          phone: process.env.ADMIN_PHONE || '0000000000',
          address: process.env.ADMIN_ADDRESS || 'Admin Office',
          role: 'admin'
        }
      });
      console.log(`Created new admin user: ${email}`);
    }

    console.log('Done. You can now login with the admin account.');
    console.log('Email:', email);
    console.log('Password:', password);

    await prisma.$disconnect();
    process.exit(0);
  } catch (err) {
    console.error('Failed to create admin user:', err);
    await prisma.$disconnect().catch(() => {});
    process.exit(1);
  }
}

createAdmin();