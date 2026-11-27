-- ============================================================================
-- INTPRO — Elektron shartnoma moduli: 002 to'lov cheklari, qaytarish so'rovlari, kirish muddati
-- ============================================================================
-- * contract_files            — to'lov va qaytarish cheklari (rasm/PDF), baytlari bazada (Railway diski vaqtinchalik)
-- * contract_refund_requests  — o'quvchining "pulni qaytaring" so'rovi
-- * contracts.access_*        — kirish qachondan qachongacha berilgani, bekor qilingani
-- * contract_payments.receipt_file_id — to'lov/qaytarish qaysi chek asosida qayd etilgani
-- Chek fayli o'zgarmaydi va o'chirilmaydi (trigger); faqat holati (kutilmoqda → tasdiqlangan/rad etilgan) o'zgaradi.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS contract_files (
  id                 SERIAL PRIMARY KEY,
  contract_id        INT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  kind               VARCHAR(20) NOT NULL CHECK (kind IN ('payment_receipt', 'refund_receipt')),
  status             VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'attached')),
  uploaded_by_type   VARCHAR(20) NOT NULL CHECK (uploaded_by_type IN ('customer', 'admin')),
  uploaded_by_id     BIGINT,
  uploaded_by_name   VARCHAR(255),
  source             VARCHAR(20) NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'miniapp', 'bot', 'admin')),
  file_name          VARCHAR(200),
  mime               VARCHAR(80) NOT NULL,
  size               INT NOT NULL CHECK (size > 0 AND size <= 10485760),
  sha256             CHAR(64) NOT NULL,
  bytes              BYTEA NOT NULL,
  declared_amount    BIGINT,
  note               TEXT,
  reviewed_by        BIGINT,
  reviewed_by_name   VARCHAR(255),
  reviewed_at        TIMESTAMPTZ,
  review_note        TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contract_files_contract ON contract_files(contract_id, id);
CREATE INDEX IF NOT EXISTS idx_contract_files_pending ON contract_files(status) WHERE status = 'pending';

ALTER TABLE contract_payments ADD COLUMN IF NOT EXISTS receipt_file_id INT REFERENCES contract_files(id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS contract_refund_requests (
  id                SERIAL PRIMARY KEY,
  contract_id       INT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  reason            TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 2000),
  status            VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected')),
  requested_via     VARCHAR(20) NOT NULL DEFAULT 'miniapp',
  resolved_by       BIGINT,
  resolved_by_name  VARCHAR(255),
  resolved_at       TIMESTAMPTZ,
  resolution_note   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contract_refund_open ON contract_refund_requests(status, created_at DESC);

ALTER TABLE contracts ADD COLUMN IF NOT EXISTS access_until TIMESTAMPTZ;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS access_granted_by_name VARCHAR(255);
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS access_revoked_at TIMESTAMPTZ;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;

-- Chek fayli: mazmuni o'zgarmaydi, o'chirilmaydi
CREATE OR REPLACE FUNCTION contract_files_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: chek faylini o''chirib bo''lmaydi' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.bytes IS DISTINCT FROM OLD.bytes OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.uploaded_by_type IS DISTINCT FROM OLD.uploaded_by_type OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: chek faylini o''zgartirib bo''lmaydi' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'pending' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: chek allaqachon ko''rib chiqilgan' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_contract_files_guard ON contract_files;
CREATE TRIGGER trg_contract_files_guard BEFORE UPDATE OR DELETE ON contract_files
  FOR EACH ROW EXECUTE FUNCTION contract_files_guard();

COMMIT;
