import fs from "fs";
import crypto from "crypto";
import mariadb from "mariadb";
import { faker } from "@faker-js/faker";
import { pipeline } from "@huggingface/transformers";

const DB_CONFIG = {
  host: "127.0.0.1",
  port: 3306,
  user: "pdpa_admin",
  password: "admin_pass123",
  database: "pdpa_marketing_db",
};

const TOTAL_RECORDS = parseInt(process.argv[2], 10) || 50000;
const BATCH_SIZE = 1000;
const OPT_IN_RATE = 0.8; // ยินยอมรับการตลาด 80%, ไม่ยินยอม 20%

const BEHAVIOR_TEMPLATES = {
  Electronics: [
    "Comparing wireless noise-canceling headphones, mechanical keyboards, and USB-C hubs.",
    "Reading reviews on budget smartphones, fast chargers, and smart home security cameras.",
  ],
  "Eco-Friendly": [
    "Looking for zero-waste reusable bamboo kitchenware and biodegradable packaging.",
    "Interested in organic cotton clothing, sustainable lifestyle, and plastic-free home products.",
  ],
  WFH_Ergonomic: [
    "Experiencing lower back pain from working at home all day, looking for posture support.",
    "Searching for home office desk setup, lumbar support, and stretching equipment for remote work.",
  ],
  Churn_Risk: [
    "Very disappointed with the recent price increase and slow delivery service, considering switching.",
    "Product quality feels lower than before and customer support did not resolve my complaint.",
  ],
  General: [
    "Browsing casual weekend outfits, running sneakers, and everyday tote bags.",
    "Searching for ceramic coffee mugs, blackout curtains, and scented candles for the living room.",
  ],
};

const CAMPAIGN_QUERIES = {
  rule_based: "Wireless headphones smartphones keyboards electronics gadgets",
  lookalike: "Eco-friendly sustainable organic zero-waste reusable products",
  cross_sell:
    "Work from home back pain posture support ergonomic fitness stretching",
  retention:
    "Unhappy customer complaint high price slow delivery poor quality switching brand",
  flash_sale: "Eco-friendly sustainable organic zero-waste reusable products",
};

function gaussianNoise(stdDev = 0.03) {
  let u = 0,
    v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v) * stdDev;
}

function addNoiseAndNormalize(baseVec) {
  const noisy = baseVec.map((val) => val + gaussianNoise(0.03));
  const norm = Math.sqrt(noisy.reduce((sum, val) => sum + val * val, 0));
  return noisy.map((val) => (norm > 0 ? val / norm : val));
}

async function main() {
  console.log("Loading Xenova/all-MiniLM-L6-v2 model in Node.js...");
  const extractor = await pipeline(
    "feature-extraction",
    "Xenova/all-MiniLM-L6-v2",
  );
  faker.seed(42);

  // สร้าง Base Embeddings ล่วงหน้า
  const baseEmbeddings = {};
  for (const [intent, texts] of Object.entries(BEHAVIOR_TEMPLATES)) {
    baseEmbeddings[intent] = [];
    for (const text of texts) {
      const out = await extractor(text, { pooling: "mean", normalize: true });
      baseEmbeddings[intent].push(Array.from(out.data));
    }
  }

  // สร้างและบันทึก Query Vectors ทั้ง 5 แคมเปญ
  const savedQueries = {};
  for (const [key, text] of Object.entries(CAMPAIGN_QUERIES)) {
    const out = await extractor(text, { pooling: "mean", normalize: true });
    savedQueries[key] = Array.from(out.data).map((x) => Number(x.toFixed(6)));
  }
  fs.writeFileSync(
    "./query_vectors.json",
    JSON.stringify(savedQueries, null, 2),
    "utf8",
  );
  console.log("Saved all 5 campaign query vectors to query_vectors.json");

  const conn = await mariadb.createConnection(DB_CONFIG);
  await conn.query("SET FOREIGN_KEY_CHECKS = 0");
  await conn.query("TRUNCATE TABLE customer_vectors");
  await conn.query("TRUNCATE TABLE customers_pii");
  await conn.query("SET FOREIGN_KEY_CHECKS = 1");

  const generalCats = ["Fashion", "Home & Living", "Home Fitness"];
  let piiBatch = [];
  let vecBatch = [];

  console.log(
    `Generating and inserting ${TOTAL_RECORDS.toLocaleString()} synthetic records...`,
  );

  for (let i = 1; i <= TOTAL_RECORDS; i++) {
    const anonId = crypto.randomUUID();
    const consent = Math.random() < OPT_IN_RATE ? 1 : 0;

    const r = Math.random();
    let purchaseCat, intent;

    if (r < 0.05) {
      purchaseCat = "Electronics";
      intent = "Electronics";
    } else if (r < 0.06) {
      purchaseCat = "Eco-Friendly";
      intent = "Eco-Friendly";
    } else if (r < 0.09) {
      purchaseCat = generalCats[Math.floor(Math.random() * generalCats.length)];
      intent = "Eco-Friendly"; // Lookalike
    } else if (r < 0.12) {
      purchaseCat = "Electronics"; // ความต้องการแฝงข้ามหมวดหมู่
      intent = "WFH_Ergonomic";
    } else if (r < 0.15) {
      purchaseCat = generalCats[Math.floor(Math.random() * generalCats.length)];
      intent = "Churn_Risk";
    } else {
      purchaseCat = generalCats[Math.floor(Math.random() * generalCats.length)];
      intent = "General";
    }

    const idx = Math.floor(Math.random() * BEHAVIOR_TEMPLATES[intent].length);
    const behaviorText = BEHAVIOR_TEMPLATES[intent][idx];
    const noisyVec = addNoiseAndNormalize(baseEmbeddings[intent][idx]);
    const vecStr = `[${noisyVec.map((x) => x.toFixed(5)).join(",")}]`;

    piiBatch.push([
      anonId,
      faker.person.fullName(),
      faker.internet.email(),
      faker.helpers.replaceSymbols("08#-###-####"),
      purchaseCat,
      consent,
    ]);
    vecBatch.push([anonId, behaviorText, intent, vecStr]);

    if (piiBatch.length === BATCH_SIZE || i === TOTAL_RECORDS) {
      await conn.batch(
        `INSERT INTO customers_pii
         (anon_id, full_name, email, phone, purchase_category, marketing_consent)
         VALUES (?, ?, ?, ?, ?, ?)`,
        piiBatch,
      );
      await conn.batch(
        `INSERT INTO customer_vectors
         (anon_id, behavior_summary, ground_truth_intent, behavior_vec)
         VALUES (?, ?, ?, VEC_FromText(?))`,
        vecBatch,
      );
      piiBatch = [];
      vecBatch = [];
      if (i % 10000 === 0 || i === TOTAL_RECORDS) {
        console.log(
          `Inserted ${i.toLocaleString()} / ${TOTAL_RECORDS.toLocaleString()} records...`,
        );
      }
    }
  }
  console.log("Updating table statistics (ANALYZE TABLE)...");
  await conn.query("ANALYZE TABLE customers_pii, customer_vectors");
  await conn.end();

  console.log("Done! Database is ready for benchmarking.");
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
