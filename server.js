const fs = require("fs");
const express = require("express");
const mariadb = require("mariadb");
const cors = require("cors");
const { performance } = require("perf_hooks");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

// Pool หลัก (Admin/System)
const adminPool = mariadb.createPool({
  host: "127.0.0.1",
  port: 3306,
  user: "pdpa_admin",
  password: "admin_pass123",
  database: "pdpa_marketing_db",
});

// Pool นักวิเคราะห์ (RBAC: เห็นเฉพาะตาราง customer_vectors)
const analystPool = mariadb.createPool({
  host: "localhost",
  user: "marketing_analyst",
  password: "analyst_pass123",
  database: "pdpa_marketing_db",
  connectionLimit: 5,
});

let cachedQueryVectors = null;
function getQueryVectors() {
  if (!cachedQueryVectors) {
    if (!fs.existsSync("./query_vectors.json")) {
      throw new Error(
        'query_vectors.json not found. Please run "node seed_data.mjs" first.',
      );
    }
    cachedQueryVectors = JSON.parse(
      fs.readFileSync("./query_vectors.json", "utf8"),
    );
  }
  return cachedQueryVectors;
}

const SCENARIO_CONFIG = {
  rule_based: {
    name: "1. Rule-Based / Loyalty (Electronics)",
    sqlWhere: `p.purchase_category = 'Electronics'`,
    expectedIntent: "Electronics",
  },
  lookalike: {
    name: "2. Lookalike / Product Launch (Eco-Friendly)",
    sqlWhere: `p.purchase_category = 'Eco-Friendly'`,
    expectedIntent: "Eco-Friendly",
  },
  cross_sell: {
    name: "3. Cross-Selling (Latent WFH / Back Pain)",
    sqlWhere: `p.purchase_category = 'Home Fitness'`,
    expectedIntent: "WFH_Ergonomic",
  },
  retention: {
    name: "4. Retention / Churn Prevention",
    sqlWhere: `v.behavior_summary LIKE '%complaint%'`,
    expectedIntent: "Churn_Risk",
  },
  flash_sale: {
    name: "5. Real-Time Opt-Out / Flash Sale (50 Sudden Opt-Outs)",
    sqlWhere: `p.purchase_category = 'Eco-Friendly'`,
    expectedIntent: "Eco-Friendly",
    simulateOptOut: true,
  },
};

// 1. รัน Benchmark เปรียบเทียบทั้ง 3 รูปแบบ (Table 1)
app.post("/api/benchmark", async (req, res) => {
  const { scenario = "lookalike", topK = 500, runs = 10 } = req.body;
  let conn;

  try {
    const queryVectors = getQueryVectors();
    const cfg = SCENARIO_CONFIG[scenario] || SCENARIO_CONFIG.lookalike;
    const queryVecStr = `[${queryVectors[scenario].join(",")}]`;

    conn = await adminPool.getConnection();
    const [countRow] = await conn.query(
      `SELECT COUNT(*) AS total FROM customers_pii`,
    );
    const datasetSize = Number(countRow.total);
    // กรณีแคมเปญ 5: จำลองลูกค้า 50 คนกดถอนความยินยอมทันทีก่อนยิงแคมเปญ
    let optedOutIds = [];
    if (cfg.simulateOptOut) {
      const targets = await conn.query(
        `SELECT p.anon_id FROM customers_pii p
         INNER JOIN customer_vectors v ON p.anon_id = v.anon_id
         WHERE v.ground_truth_intent = 'Eco-Friendly' AND p.marketing_consent = TRUE
         LIMIT 50`,
      );
      optedOutIds = targets.map((r) => r.anon_id);
      if (optedOutIds.length > 0) {
        await conn.query(
          `UPDATE customers_pii SET marketing_consent = FALSE WHERE anon_id IN (?)`,
          [optedOutIds],
        );
      }
    }

    // --- Approach 1: Relational (SQL Rule-Based) ---
    let relTime = 0,
      relRows = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      relRows = await conn.query(
        `SELECT p.anon_id, p.marketing_consent, v.ground_truth_intent
         FROM customers_pii p
         INNER JOIN customer_vectors v ON p.anon_id = v.anon_id
         WHERE ${cfg.sqlWhere}`,
      );
      relTime += performance.now() - t0;
    }
    const relOptIn = relRows.filter((r) => Boolean(r.marketing_consent)).length;
    const relTruePos = relRows.filter(
      (r) => r.ground_truth_intent === cfg.expectedIntent,
    ).length;
    const relPrecision = relRows.length
      ? +((relTruePos / relRows.length) * 100).toFixed(1)
      : 0;

    // --- Approach 2: Standalone Vector Search ---
    let vecTime = 0,
      vecRows = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      vecRows = await conn.query(
        `SELECT anon_id, ground_truth_intent,
                VEC_DISTANCE_COSINE(behavior_vec, VEC_FromText(?)) AS dist
         FROM customer_vectors
         ORDER BY dist ASC LIMIT ?`,
        [queryVecStr, Number(topK)],
      );
      vecTime += performance.now() - t0;
    }
    const vecTruePos = vecRows.filter(
      (r) => r.ground_truth_intent === cfg.expectedIntent,
    ).length;
    const vecPrecision = vecRows.length
      ? +((vecTruePos / vecRows.length) * 100).toFixed(1)
      : 0;

    // --- Approach 3: Hybrid (PDPA by Design) ---
    let hybTime = 0,
      hybRows = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      hybRows = await conn.query(
        `WITH top_v AS (
           SELECT anon_id, ground_truth_intent,
                  VEC_DISTANCE_COSINE(behavior_vec, VEC_FromText(?)) AS dist
           FROM customer_vectors
           ORDER BY dist ASC LIMIT ?
         )
         SELECT t.anon_id, t.ground_truth_intent, p.purchase_category, t.dist
         FROM top_v t
         INNER JOIN customers_pii p ON t.anon_id = p.anon_id
         WHERE p.marketing_consent = TRUE`,
        [queryVecStr, Number(topK)],
      );
      hybTime += performance.now() - t0;
    }
    const hybTruePos = hybRows.filter(
      (r) => r.ground_truth_intent === cfg.expectedIntent,
    ).length;
    const hybPrecision = hybRows.length
      ? +((hybTruePos / hybRows.length) * 100).toFixed(1)
      : 0;

    // คืนสถานะ Consent หลังจบการทดสอบแคมเปญ 5
    if (optedOutIds.length > 0) {
      await conn.query(
        `UPDATE customers_pii SET marketing_consent = TRUE WHERE anon_id IN (?)`,
        [optedOutIds],
      );
    }

    res.json({
      datasetSize,
      scenarioName: cfg.name,
      relational: {
        found: relRows.length,
        eligibleOptIn: relOptIn,
        precision: `${relPrecision}%`,
        latencyMs: +(relTime / runs).toFixed(2),
      },
      vector: {
        found: vecRows.length,
        eligibleOptIn: "Unverified",
        precision: `${vecPrecision}%`,
        latencyMs: +(vecTime / runs).toFixed(2),
      },
      hybrid: {
        found: vecRows.length,
        eligibleOptIn: hybRows.length,
        precision: `${hybPrecision}%`,
        latencyMs: +(hybTime / runs).toFixed(2),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    if (conn) conn.release();
  }
});

// 2. ทดสอบ PDPA Compliance และ Atomic Erasure (Table 2)
app.post("/api/pdpa-test", async (req, res) => {
  const { batchSize = 500 } = req.body;
  let adminConn, analystConn;

  try {
    // Test A: RBAC Data Minimization
    let rbacPassed = false;
    try {
      analystConn = await analystPool.getConnection();
      await analystConn.query(`SELECT full_name FROM customers_pii LIMIT 1`);
    } catch (e) {
      rbacPassed = true; // โดน Access Denied = ผ่านเกณฑ์
    } finally {
      if (analystConn) analystConn.release();
    }

    adminConn = await adminPool.getConnection();

    // Test B: Consent Enforcement
    const optOutLeak = await adminConn.query(
      `SELECT COUNT(*) AS cnt FROM v_campaign_eligible_audience v
       INNER JOIN customers_pii p ON v.anon_id = p.anon_id
       WHERE p.marketing_consent = FALSE`,
    );
    const consentAccuracy = Number(optOutLeak[0].cnt) === 0 ? "100%" : "Failed";

    // Test C: Atomic Right to Erasure (Single Record)
    const [singleTarget] = await adminConn.query(
      `SELECT anon_id FROM customers_pii LIMIT 1`,
    );
    let singleMs = 0,
      singleOrphan = 0;
    if (singleTarget) {
      const t0 = performance.now();
      await adminConn.query(`DELETE FROM customers_pii WHERE anon_id = ?`, [
        singleTarget.anon_id,
      ]);
      singleMs = +(performance.now() - t0).toFixed(2);

      const [orphanCheck] = await adminConn.query(
        `SELECT COUNT(*) AS cnt FROM customer_vectors WHERE anon_id = ?`,
        [singleTarget.anon_id],
      );
      singleOrphan = Number(orphanCheck.cnt);
    }

    // Test D: Atomic Right to Erasure (Batch)
    const batchTargets = await adminConn.query(
      `SELECT anon_id FROM customers_pii LIMIT ?`,
      [Number(batchSize)],
    );
    let batchMs = 0,
      batchOrphan = 0;
    if (batchTargets.length > 0) {
      const ids = batchTargets.map((r) => r.anon_id);
      const t0 = performance.now();
      await adminConn.beginTransaction();
      await adminConn.query(`DELETE FROM customers_pii WHERE anon_id IN (?)`, [
        ids,
      ]);
      await adminConn.commit();
      batchMs = +(performance.now() - t0).toFixed(2);

      const [orphanBatch] = await adminConn.query(
        `SELECT COUNT(*) AS cnt FROM customer_vectors WHERE anon_id IN (?)`,
        [ids],
      );
      batchOrphan = Number(orphanBatch.cnt);
    }

    res.json({
      rbac: {
        result: rbacPassed ? "0% PII exposed" : "Leak Detected",
        status: rbacPassed ? "Pass" : "Fail",
      },
      consent: {
        result: `${consentAccuracy} opt-out excluded`,
        status: consentAccuracy === "100%" ? "Pass" : "Fail",
      },
      erasureSingle: {
        result: `${singleMs} ms, ${singleOrphan} orphaned vectors`,
        status: singleOrphan === 0 ? "Pass" : "Fail",
      },
      erasureBatch: {
        result: `${batchMs} ms (${batchTargets.length} rows), ${batchOrphan} orphaned vectors`,
        status: batchOrphan === 0 ? "Pass" : "Fail",
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    if (adminConn) adminConn.release();
  }
});

app.listen(3000, () =>
  console.log("Benchmark API running at http://localhost:3000"),
);
