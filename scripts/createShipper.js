// backend/scripts/createShipper.js
// Chạy lệnh: node scripts/createShipper.js
require('dotenv').config();
const bcrypt = require('bcryptjs');
const prisma = require('../config/prisma');

async function createShipper() {
  try {
    await prisma.$connect();

    const email = (process.argv[2] || 'shipper@gmail.com').toLowerCase().trim();
    const password = process.argv[3] || 'shipper123';
    const name = 'Nhân viên giao hàng';

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const existingUser = await prisma.user.findUnique({ where: { email } });

    if (existingUser) {
      await prisma.user.update({
        where: { id: existingUser.id },
        data: {
          password: hashedPassword,
          role: 'shipper',
          name: existingUser.name || name
        }
      });
      console.log(`✅ Đã cập nhật tài khoản Shipper: ${email}`);
    } else {
      await prisma.user.create({
        data: {
          name,
          email,
          password: hashedPassword,
          phone: '0909000111',
          address: 'Kho giao hàng TP.HCM',
          role: 'shipper'
        }
      });
      console.log(`✅ Đã tạo mới tài khoản Shipper: ${email}`);
    }

    console.log('Email:', email);
    console.log('Password:', password);

    await prisma.$disconnect();
    process.exit(0);
  } catch (err) {
    console.error('❌ Lỗi tạo tài khoản Shipper:', err);
    await prisma.$disconnect().catch(() => {});
    process.exit(1);
  }
}

createShipper();