const express = require('express');
const router = express.Router();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

// Trạng thái hoạt động hiện tại của trạm RFID (lưu trên RAM)
let stationState = {
  mode: 'REGISTER',       // 'REGISTER' | 'IMPORT' | 'PACK'
  activeOrderId: null,    // ID đơn hàng đang đóng gói (khi ở chế độ PACK)
  packedCounts: {},       // { [orderItemId]: soLuongDaQuet }
  lastScannedUid: null,   // UID thẻ vừa quét gần nhất (để Web Admin tự điền)
  lastScannedAt: null,
  logs: []                // 30 lượt quét gần nhất
};

// Hàm chuyển tiếng Việt có dấu sang không dấu để màn hình OLED 0.96" hiển thị rõ nét
function toOledText(str, maxLen = 20) {
  if (!str) return '';
  const clean = str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
  return clean.length > maxLen ? clean.slice(0, maxLen - 2) + '..' : clean;
}

function pushLog(entry) {
  stationState.logs.unshift({
    id: Date.now().toString() + Math.random().toString(36).slice(2, 6),
    time: new Date().toISOString(),
    ...entry
  });
  if (stationState.logs.length > 30) {
    stationState.logs.pop();
  }
}

// 1. Lấy trạng thái hiện tại của trạm IoT (Web Admin gọi để đồng bộ)
router.get('/state', (req, res) => {
  res.json({
    success: true,
    state: stationState
  });
});

// 2. Đổi chế độ hoạt động của trạm từ Web Admin (REGISTER / IMPORT / PACK)
router.post('/mode', async (req, res) => {
  try {
    const { mode, orderId } = req.body;
    const validModes = ['REGISTER', 'IMPORT', 'PACK'];
    if (!validModes.includes(mode)) {
      return res.status(400).json({ success: false, message: 'Chế độ không hợp lệ' });
    }

    stationState.mode = mode;
    if (mode === 'PACK') {
      stationState.activeOrderId = orderId || null;
      stationState.packedCounts = {};
    } else {
      stationState.activeOrderId = null;
      stationState.packedCounts = {};
    }

    req.app.get('io')?.emit('iot:state', stationState);
    res.json({ success: true, state: stationState });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 3. Lấy danh sách toàn bộ thẻ RFID đã gán sản phẩm
router.get('/tags', async (req, res) => {
  try {
    const tags = await prisma.rfidTag.findMany({
      include: {
        product: {
          select: { id: true, name: true, price: true, images: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json({ success: true, tags });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 4. Gán thẻ RFID vào sản phẩm + size + màu (từ Web Admin)
router.post('/tags', async (req, res) => {
  try {
    const { uid, productId, size, color } = req.body;
    if (!uid || !productId) {
      return res.status(400).json({ success: false, message: 'Thiếu mã UID hoặc sản phẩm' });
    }

    const cleanUid = String(uid).trim().toUpperCase();
    const tag = await prisma.rfidTag.upsert({
      where: { uid: cleanUid },
      update: {
        productId: String(productId),
        size: size || 'M',
        color: color || 'Đen',
        status: 'active'
      },
      create: {
        uid: cleanUid,
        productId: String(productId),
        size: size || 'M',
        color: color || 'Đen'
      },
      include: { product: true }
    });

    res.json({
      success: true,
      message: `Đã gán thẻ ${cleanUid} cho ${tag.product.name}`,
      tag
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 5. Xóa liên kết thẻ RFID
router.delete('/tags/:id', async (req, res) => {
  try {
    await prisma.rfidTag.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Đã xóa thẻ RFID' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 6. API CHÍNH: ESP8266 gọi POST mỗi khi quét thẻ RFID
router.post('/scan', async (req, res) => {
  try {
    console.log('>>> [IoT Scan] Body nhan duoc:', req.body);
    const bodyData = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const rawUid = bodyData.uid || req.query?.uid;
    if (!rawUid) {
      return res.status(400).json({
        success: false,
        mode: stationState.mode,
        productName: 'LOI DU LIEU',
        message: 'Khong nhan duoc UID'
      });
    }

    const uid = String(rawUid).trim().toUpperCase();
    stationState.lastScannedUid = uid;
    stationState.lastScannedAt = new Date().toISOString();

    const existingTag = await prisma.rfidTag.findUnique({
      where: { uid },
      include: { product: true }
    });

    const currentMode = stationState.mode;
    let responsePayload = null;

    // --- CHẾ ĐỘ 1: GÁN THẺ MỚI (REGISTER) ---
    if (currentMode === 'REGISTER') {
      if (existingTag) {
        responsePayload = {
          success: true,
          mode: 'REGISTER',
          uid,
          productName: toOledText(existingTag.product.name),
          message: `Da gan: ${existingTag.size}/${toOledText(existingTag.color, 10)}`,
          webMessage: `Thẻ ${uid} hiện đang gắn với "${existingTag.product.name}" (${existingTag.size} - ${existingTag.color}).`
        };
      } else {
        responsePayload = {
          success: true,
          mode: 'REGISTER',
          uid,
          productName: `UID: ${uid}`,
          message: 'San sang gan Web',
          webMessage: `Đã nhận mã thẻ mới ${uid}. Hãy chọn sản phẩm trên Web để lưu.`
        };
      }
    }

    // --- CHẾ ĐỘ 2: NHẬP KHO NHANH (IMPORT) ---
    else if (currentMode === 'IMPORT') {
      if (!existingTag) {
        responsePayload = {
          success: false,
          mode: 'IMPORT',
          uid,
          productName: `UID: ${uid}`,
          message: 'The chua gan SP!',
          webMessage: `Cảnh báo: Thẻ ${uid} chưa được gán sản phẩm nào trong hệ thống.`
        };
      } else {
        // Cộng thêm 1 vào tồn kho trong ProductStock nếu có bản ghi khớp size/màu
        const stockRow = await prisma.productStock.findFirst({
          where: {
            productId: existingTag.productId,
            size: existingTag.size,
            color: existingTag.color
          }
        });

        if (stockRow) {
          const qtyField = 'quantity' in stockRow ? 'quantity' : ('stock' in stockRow ? 'stock' : null);
          if (qtyField) {
            await prisma.productStock.update({
              where: { id: stockRow.id },
              data: { [qtyField]: { increment: 1 } }
            });
          }
        }

        responsePayload = {
          success: true,
          mode: 'IMPORT',
          uid,
          productName: toOledText(existingTag.product.name),
          message: `+1 Kho (${existingTag.size})`,
          webMessage: `Nhập kho +1: ${existingTag.product.name} (Size ${existingTag.size} - ${existingTag.color})`
        };
      }
    }

    // --- CHẾ ĐỘ 3: ĐÓNG GÓI & KIỂM TRA ĐƠN HÀNG (PACK) ---
    else if (currentMode === 'PACK') {
      if (!stationState.activeOrderId) {
        responsePayload = {
          success: false,
          mode: 'PACK',
          uid,
          productName: 'CHUA CHON DON',
          message: 'Chon don tren Web!',
          webMessage: 'Chưa chọn đơn hàng cần đóng gói trên giao diện Admin.'
        };
      } else if (!existingTag) {
        responsePayload = {
          success: false,
          mode: 'PACK',
          uid,
          productName: `UID: ${uid}`,
          message: 'The la chua gan!',
          webMessage: `Thẻ lạ ${uid} chưa gán sản phẩm.`
        };
      } else {
        const order = await prisma.order.findUnique({
          where: { id: stationState.activeOrderId },
          include: { items: true }
        });

        if (!order) {
          responsePayload = {
            success: false,
            mode: 'PACK',
            uid,
            productName: 'LOI DON HANG',
            message: 'Khong tim thay don',
            webMessage: 'Không tìm thấy đơn hàng đang chọn.'
          };
        } else {
          // Tìm dòng sản phẩm khớp trong đơn hàng
          const matchedItem = order.items.find(
            (item) =>
              item.productId === existingTag.productId &&
              (stationState.packedCounts[item.id] || 0) < item.quantity
          );

          if (!matchedItem) {
            const belongsToOrder = order.items.some((item) => item.productId === existingTag.productId);
            responsePayload = {
              success: false,
              mode: 'PACK',
              uid,
              productName: toOledText(existingTag.product.name),
              message: belongsToOrder ? 'Da quet du SL!' : 'SAI SAN PHAM!',
              webMessage: belongsToOrder
                ? `Sản phẩm "${existingTag.product.name}" đã quét đủ số lượng trong đơn.`
                : `Sai món! "${existingTag.product.name}" không có trong đơn hàng này.`
            };
          } else {
            stationState.packedCounts[matchedItem.id] = (stationState.packedCounts[matchedItem.id] || 0) + 1;
            stationState.packedCounts[matchedItem.productId] = (stationState.packedCounts[matchedItem.productId] || 0) + 1;

            const isOrderCompleted = order.items.every(
              (item) => (stationState.packedCounts[item.id] || 0) >= item.quantity
            );

            if (isOrderCompleted && ['pending', 'processing'].includes(order.orderStatus)) {
              await prisma.order.update({
                where: { id: order.id },
                data: { orderStatus: 'shipped' }
              });
            }

            responsePayload = {
              success: true,
              mode: 'PACK',
              uid,
              productName: toOledText(existingTag.product.name),
              message: isOrderCompleted ? 'DU DON -> GIAO HANG' : `OK (${stationState.packedCounts[matchedItem.id]}/${matchedItem.quantity})`,
              webMessage: isOrderCompleted
                ? `Đơn hàng đã đủ sản phẩm và tự động chuyển sang trạng thái Đang giao (shipped)!`
                : `Khớp sản phẩm: ${existingTag.product.name} (${stationState.packedCounts[matchedItem.id]}/${matchedItem.quantity})`
            };
          }
        }
      }
    }

    pushLog({
      uid,
      mode: currentMode,
      success: responsePayload.success,
      productName: existingTag ? existingTag.product.name : `Thẻ chưa gán (${uid})`,
      message: responsePayload.webMessage
    });

    req.app.get('io')?.emit('iot:scan', {
      scan: responsePayload,
      state: stationState
    });

    return res.json(responsePayload);
  } catch (error) {
    console.error('Lỗi /api/iot/scan:', error);
    return res.status(500).json({
      success: false,
      mode: stationState.mode,
      productName: 'LOI SERVER',
      message: 'Loi xu ly Backend'
    });
  }
});

module.exports = router;