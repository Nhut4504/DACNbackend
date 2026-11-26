// backend/services/aiChatService.js
const { GoogleGenerativeAI } = require('@google/generative-ai');
const prisma = require('../config/prisma');
const { safeParseJson } = require('../utils/prismaFormatters');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const generateChatResponse = async (userMessage) => {
  let shopData = '';
  try {
    const products = await prisma.product.findMany({
      take: 50,
      include: { stock: true }
    });

    shopData = products
      .map(p => {
        const totalQuantity = p.stock ? p.stock.reduce((sum, item) => sum + item.quantity, 0) : 0;
        const status = totalQuantity > 0 ? 'Còn hàng' : 'Hết hàng';

        const parsedSizes = safeParseJson(p.sizes, []);
        const parsedColors = safeParseJson(p.colors, []);

        const sizes = parsedSizes.length > 0 ? parsedSizes.join(', ') : 'Freesize';
        const colors = parsedColors.length > 0 ? parsedColors.join(', ') : 'Mặc định';

        return `- ${p.name} | Giá: ${p.price} VNĐ | Màu: ${colors} | Size: ${sizes} | Tình trạng: ${status}`;
      })
      .join('\n');
  } catch (error) {
    console.error('Lỗi lấy dữ liệu DB cho AI:', error);
    shopData = 'Hiện tại hệ thống đang bảo trì kho hàng.';
  }

  const systemInstruction = `Bạn là nhân viên tư vấn bán hàng của DACNFashionShop.
  Quy tắc TỐI THƯỢNG (ép tốc độ phản hồi):
  1. Luôn xưng "mình" và gọi khách là "bạn".
  2. TRẢ LỜI NGAY LẬP TỨC. Đi thẳng vào vấn đề, KHÔNG vòng vo, KHÔNG phân tích, KHÔNG chào hỏi lặp lại nếu không cần thiết. Tối đa 2 câu (dưới 40 chữ).
  3. CHỈ TƯ VẤN DỰA TRÊN KHO HÀNG SAU ĐÂY, tuyệt đối không bịa dữ liệu:
  --- KHO HÀNG HIỆN TẠI ---
  ${shopData}
  -------------------------
  4. Nếu có hàng: Báo giá, màu, size. Nếu không có: Báo hết và gọi tên 1 sản phẩm khác để gợi ý.`;

  const activeModels = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];

  for (const modelName of activeModels) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction,
        generationConfig: {
          maxOutputTokens: 100,
          temperature: 0.2
        }
      });

      const result = await model.generateContent(userMessage);
      return result.response.text();
    } catch (error) {
      console.warn(`[Gemini Warning] Model ${modelName} lỗi, đang thử model khác...`);
    }
  }

  throw new Error('Hệ thống AI đang quá tải, vui lòng thử lại sau!');
};

module.exports = { generateChatResponse };