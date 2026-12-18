CREATE DATABASE IF NOT EXISTS pdpa_marketing_db
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE pdpa_marketing_db;

-- 1. โซนความลับ: เก็บข้อมูลส่วนบุคคล (PII) และสถานะ Consent
CREATE TABLE IF NOT EXISTS customers_pii (
    anon_id CHAR(36) PRIMARY KEY,
    full_name VARCHAR(150) NOT NULL,
    email VARCHAR(150) NOT NULL,
    phone VARCHAR(30) NOT NULL,
    purchase_category VARCHAR(50) NOT NULL,
    marketing_consent BOOLEAN NOT NULL DEFAULT TRUE,
    consent_updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_category (purchase_category),
    INDEX idx_consent (marketing_consent)
) ENGINE=InnoDB;

-- 2. โซนวิเคราะห์: เก็บพฤติกรรมแบบ Vector (ไม่มี PII) + ลบแบบ Atomic ด้วย ON DELETE CASCADE
CREATE TABLE IF NOT EXISTS customer_vectors (
    anon_id CHAR(36) PRIMARY KEY,
    behavior_summary TEXT NOT NULL,
    ground_truth_intent VARCHAR(50) NOT NULL DEFAULT 'General',
    behavior_vec VECTOR(384) NOT NULL,
    VECTOR INDEX idx_behavior_vec (behavior_vec) M=16 DISTANCE=cosine,
    CONSTRAINT fk_pii_cascade
        FOREIGN KEY (anon_id) REFERENCES customers_pii(anon_id)
        ON DELETE CASCADE
) ENGINE=InnoDB;

-- 3. View สำหรับส่งแคมเปญ (กรองเฉพาะผู้ยินยอม 100%)
CREATE OR REPLACE VIEW v_campaign_eligible_audience AS
SELECT 
    v.anon_id,
    p.full_name,
    p.email,
    p.purchase_category,
    v.behavior_summary,
    v.behavior_vec
FROM customer_vectors v
INNER JOIN customers_pii p ON v.anon_id = p.anon_id
WHERE p.marketing_consent = TRUE;

-- 4. การแบ่งสิทธิ์ RBAC ตามหลัก Data Minimization
CREATE USER IF NOT EXISTS 'marketing_analyst'@'localhost' IDENTIFIED BY 'analyst_pass123';
GRANT SELECT ON pdpa_marketing_db.customer_vectors TO 'marketing_analyst'@'localhost';

CREATE USER IF NOT EXISTS 'campaign_activator'@'localhost' IDENTIFIED BY 'activator_pass123';
GRANT SELECT ON pdpa_marketing_db.v_campaign_eligible_audience TO 'campaign_activator'@'localhost';

FLUSH PRIVILEGES;