// backend/scripts/computerProductsEmbeddings.js
const prisma = require('../config/prisma');
const { safeParseJson } = require('../utils/prismaFormatters');
const fs = require('fs');
const path = require('path');
const Jimp = require('jimp');

let cachedProducts = [];
let visionModel = null;
let processor = null;
let RawImage = null;

function createDummyVector(dimension = 512) {
  return Array.from({ length: dimension }, () => Math.random() - 0.5);
}

async function getEmbedder() {
  if (!visionModel) {
    console.log('⏳ Đang nạp thư viện AI (Chế độ thủ công)...');
    const module = await import('@xenova/transformers');

    RawImage = module.RawImage;
    processor = await module.AutoProcessor.from_pretrained('Xenova/clip-vit-base-patch32');
    visionModel = await module.CLIPVisionModelWithProjection.from_pretrained(
      'Xenova/clip-vit-base-patch32'
    );

    console.log('✅ Model AI đã sẵn sàng (Vision Only)!');
  }
  return { visionModel, processor, RawImage };
}

async function generateEmbedding(rawImageInput) {
  const { visionModel, processor } = await getEmbedder();
  const image_inputs = await processor(rawImageInput);
  const { image_embeds } = await visionModel(image_inputs);

  const vector = Array.from(image_embeds.data);
  const magnitude = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0));
  return vector.map(val => val / magnitude);
}

async function generateEmbeddingFromBuffer(buffer) {
  try {
    const { RawImage } = await getEmbedder();
    const image = await Jimp.read(buffer);
    image.resize(224, 224);

    const rawImage = new RawImage(
      new Uint8Array(image.bitmap.data),
      image.bitmap.width,
      image.bitmap.height,
      4
    );

    return await generateEmbedding(rawImage);
  } catch (error) {
    console.error('❌ Lỗi xử lý ảnh upload:', error.message);
    throw new Error('Không thể phân tích hình ảnh này. Hãy thử ảnh khác.');
  }
}

function getCachedProducts() {
  return cachedProducts;
}

async function initializeProductEmbeddings() {
  console.log('🔄 Đang tải sản phẩm từ Database...');

  try {
    const dbProducts = await prisma.product.findMany({
      select: { id: true, name: true, images: true, price: true }
    });

    if (dbProducts.length === 0) {
      console.log('⚠️ Database trống!');
      return;
    }

    const tempCache = [];
    await getEmbedder();

    let successReal = 0;
    let successDummy = 0;

    console.log(`📦 Tìm thấy ${dbProducts.length} sản phẩm. Bắt đầu xử lý...`);

    for (const product of dbProducts) {
      const images = safeParseJson(product.images, []);
      const imageUrl = images.length > 0 ? images[0] : '';

      let embedding = null;

      if (!imageUrl) {
        embedding = createDummyVector();
        successDummy++;
      } else {
        try {
          let buffer = null;

          if (imageUrl.startsWith('http')) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 8000);
            const response = await fetch(imageUrl, {
              headers: { 'User-Agent': 'Mozilla/5.0' },
              signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const contentType = response.headers.get('content-type');
            if (contentType && (contentType.includes('webp') || contentType.includes('avif'))) {
              throw new Error('Format not supported');
            }
            const arrayBuffer = await response.arrayBuffer();
            buffer = Buffer.from(arrayBuffer);
          } else {
            const relativePath = imageUrl.startsWith('/') ? imageUrl.slice(1) : imageUrl;
            const fullPath = path.join(__dirname, '..', relativePath);
            if (!fs.existsSync(fullPath)) throw new Error('File not found');
            buffer = fs.readFileSync(fullPath);
          }

          const { RawImage } = await getEmbedder();
          const image = await Jimp.read(buffer);
          image.resize(224, 224);
          const rawImage = new RawImage(
            new Uint8Array(image.bitmap.data),
            image.bitmap.width,
            image.bitmap.height,
            4
          );

          embedding = await generateEmbedding(rawImage);
          successReal++;
          process.stdout.write('✅');
        } catch (err) {
          embedding = createDummyVector();
          successDummy++;
          process.stdout.write('🔸');
        }
      }

      tempCache.push({
        id: product.id,
        name: product.name,
        image: imageUrl || '/placeholder.jpg',
        price: product.price,
        embedding
      });
    }

    console.log(`\n\n📊 KẾT QUẢ XỬ LÝ:`);
    console.log(`   ✨ Ảnh thật (AI):     ${successReal}`);
    console.log(`   🔸 Giả lập (Dummy):  ${successDummy}`);
    console.log(`   🚀 TỔNG CỘNG:        ${tempCache.length}/${dbProducts.length} sản phẩm sẵn sàng!`);

    cachedProducts = tempCache;
  } catch (error) {
    console.error('\n❌ Lỗi hệ thống nghiêm trọng:', error);
  }
}

function cosineSimilarity(vecA, vecB) {
  let dotProduct = 0.0;
  let normA = 0.0;
  let normB = 0.0;
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

module.exports = {
  getCachedProducts,
  generateEmbedding,
  generateEmbeddingFromBuffer,
  cosineSimilarity,
  initializeProductEmbeddings
};