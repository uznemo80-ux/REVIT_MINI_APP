-- ============================================================================
-- INTPRO — Elektron shartnoma moduli: 001 asosiy sxema
-- ============================================================================
-- Faqat CONTRACTS_ENABLED=true bo'lganda services/contracts/migrate.js qo'llaydi
-- (app_migrations kaliti: 'contracts:001_contracts.sql'). Mavjud jadvallarga
-- faqat FK orqali bog'lanadi, ularning ustunlarini O'ZGARTIRMAYDI.
--
-- Himoya qatlamlari (DB triggerlari):
--   * contract_versions — draftdan chiqqan versiya matni/shartlari o'zgarmaydi
--   * contracts         — 'accepted' bo'lgan shartnoma snapshot/PDF'i o'zgarmaydi
--   * contract_participants — tasdiqlangan shartnoma ishtirokchisi o'zgarmaydi
--   * contract_audit_logs, contract_acceptances, contract_payments,
--     contract_clause_reviews — faqat INSERT (UPDATE/DELETE taqiqlangan)
--   * contract_audit_logs — hash zanjiri (prev_hash -> row_hash)
-- Eslatma: DB egasi triggerlarni o'chira oladi; bu ilova darajasidagi himoya.
--
-- Rollback (faqat test bazada!):
--   DROP TABLE contract_audit_logs, contract_otp_codes, contract_payments,
--     contract_objections, contract_acceptances, contract_participants,
--     contracts, contract_clause_reviews, contract_versions, contract_templates CASCADE;
--   DROP SEQUENCE contract_number_seq; DELETE FROM app_migrations WHERE key LIKE 'contracts:%';
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. SHABLONLAR
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS contract_templates (
  id            SERIAL PRIMARY KEY,
  code          VARCHAR(60)  NOT NULL UNIQUE,
  title         VARCHAR(255) NOT NULL,
  description   TEXT,
  course_id     INT REFERENCES courses(id) ON DELETE SET NULL,
  status        VARCHAR(20)  NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by    BIGINT,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 2. VERSIYALAR (1.0, 1.1, 1.2 ...)
-- clauses: [{ key, title, body, requires_legal_review, legal_category }]
-- terms:   { course_title, price, discount_percent, course_duration, ... }
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS contract_versions (
  id                 SERIAL PRIMARY KEY,
  template_id        INT NOT NULL REFERENCES contract_templates(id) ON DELETE RESTRICT,
  major              INT NOT NULL CHECK (major >= 1),
  minor              INT NOT NULL CHECK (minor >= 0),
  version_label      VARCHAR(20) NOT NULL,
  parent_version_id  INT REFERENCES contract_versions(id) ON DELETE RESTRICT,
  status             VARCHAR(20) NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'legal_review', 'approved', 'active', 'retired')),
  title              VARCHAR(255) NOT NULL,
  clauses            JSONB NOT NULL DEFAULT '[]',
  terms              JSONB NOT NULL DEFAULT '{}',
  change_summary     JSONB NOT NULL DEFAULT '{}',
  change_note        TEXT,
  content_hash       CHAR(64),
  created_by         BIGINT,
  created_by_name    VARCHAR(255),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by       BIGINT,
  submitted_at       TIMESTAMPTZ,
  approved_by        BIGINT,
  approved_at        TIMESTAMPTZ,
  activated_by       BIGINT,
  activated_at       TIMESTAMPTZ,
  retired_at         TIMESTAMPTZ,
  UNIQUE (template_id, major, minor)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_contract_versions_one_active
  ON contract_versions(template_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_contract_versions_template ON contract_versions(template_id, major DESC, minor DESC);

-- Yuridik tekshiruv belgilari (bandga yurist ko'rib chiqqani haqida qayd) — faqat INSERT
CREATE TABLE IF NOT EXISTS contract_clause_reviews (
  id             SERIAL PRIMARY KEY,
  version_id     INT NOT NULL REFERENCES contract_versions(id) ON DELETE RESTRICT,
  clause_key     VARCHAR(80) NOT NULL,
  reviewed_by    BIGINT,
  reviewer_name  VARCHAR(255),
  note           TEXT,
  reviewed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (version_id, clause_key)
);

-- ---------------------------------------------------------------------------
-- 3. INDIVIDUAL SHARTNOMALAR
-- ---------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS contract_number_seq START 1;

CREATE TABLE IF NOT EXISTS contracts (
  id                    SERIAL PRIMARY KEY,
  contract_number       VARCHAR(40) NOT NULL UNIQUE,
  template_id           INT NOT NULL REFERENCES contract_templates(id) ON DELETE RESTRICT,
  version_id            INT NOT NULL REFERENCES contract_versions(id) ON DELETE RESTRICT,
  course_id             INT REFERENCES courses(id) ON DELETE SET NULL,
  course_title          VARCHAR(255),
  user_id               INT REFERENCES users(id) ON DELETE SET NULL,
  telegram_id           BIGINT,
  status                VARCHAR(20) NOT NULL DEFAULT 'created'
                        CHECK (status IN ('created', 'viewed', 'objected', 'accepted', 'rejected', 'cancelled', 'expired')),
  is_test               BOOLEAN NOT NULL DEFAULT TRUE,
  channel               VARCHAR(20) NOT NULL DEFAULT 'other' CHECK (channel IN ('telegram', 'instagram', 'other')),
  individual_terms      JSONB NOT NULL DEFAULT '{}',
  token_hash            CHAR(64) UNIQUE,
  token_expires_at      TIMESTAMPTZ,
  token_revoked_at      TIMESTAMPTZ,
  link_code_hash        CHAR(64),
  link_code_expires_at  TIMESTAMPTZ,
  first_viewed_at       TIMESTAMPTZ,
  accepted_at           TIMESTAMPTZ,
  snapshot_json         JSONB,
  snapshot_text         TEXT,
  snapshot_hash         CHAR(64),
  pdf_bytes             BYTEA,
  pdf_sha256            CHAR(64),
  payment_status        VARCHAR(20) NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'partial', 'paid', 'refunded')),
  paid_amount           BIGINT NOT NULL DEFAULT 0,
  installment_agreed    BOOLEAN NOT NULL DEFAULT FALSE,
  access_status         VARCHAR(20) NOT NULL DEFAULT 'none' CHECK (access_status IN ('none', 'granted', 'revoked')),
  access_granted_at     TIMESTAMPTZ,
  access_granted_by     BIGINT,
  cancelled_at          TIMESTAMPTZ,
  cancelled_by          BIGINT,
  cancel_reason         TEXT,
  replaces_contract_id  INT REFERENCES contracts(id) ON DELETE RESTRICT,
  created_by            BIGINT,
  created_by_name       VARCHAR(255),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (status <> 'accepted' OR (snapshot_hash IS NOT NULL AND pdf_sha256 IS NOT NULL AND accepted_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_contracts_status   ON contracts(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_contracts_user     ON contracts(user_id);
CREATE INDEX IF NOT EXISTS idx_contracts_tg       ON contracts(telegram_id);
CREATE INDEX IF NOT EXISTS idx_contracts_version  ON contracts(version_id);
CREATE INDEX IF NOT EXISTS idx_contracts_linkcode ON contracts(link_code_hash) WHERE link_code_hash IS NOT NULL;

-- Xaridor (ishtirokchi) ma'lumotlari
CREATE TABLE IF NOT EXISTS contract_participants (
  id                  SERIAL PRIMARY KEY,
  contract_id         INT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  role                VARCHAR(20) NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer')),
  first_name          VARCHAR(120) NOT NULL,
  last_name           VARCHAR(120) NOT NULL,
  birth_date          DATE NOT NULL,
  phone               VARCHAR(20) NOT NULL,
  phone_verified_at   TIMESTAMPTZ,
  phone_verify_method VARCHAR(20),
  email               VARCHAR(255),
  telegram_id         BIGINT,
  user_id             INT REFERENCES users(id) ON DELETE SET NULL,
  privacy_consent_at  TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (contract_id, role)
);
CREATE INDEX IF NOT EXISTS idx_contract_participants_phone ON contract_participants(phone);
CREATE INDEX IF NOT EXISTS idx_contract_participants_name  ON contract_participants(lower(last_name), lower(first_name));

-- Rozilik qaydlari — faqat INSERT
CREATE TABLE IF NOT EXISTS contract_acceptances (
  id               SERIAL PRIMARY KEY,
  contract_id      INT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  participant_id   INT NOT NULL REFERENCES contract_participants(id) ON DELETE RESTRICT,
  version_id       INT NOT NULL REFERENCES contract_versions(id) ON DELETE RESTRICT,
  accepted_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_confirmed   BOOLEAN NOT NULL CHECK (read_confirmed),
  agree_confirmed  BOOLEAN NOT NULL CHECK (agree_confirmed),
  otp_verified     BOOLEAN NOT NULL DEFAULT FALSE,
  snapshot_hash    CHAR(64) NOT NULL,
  pdf_sha256       CHAR(64) NOT NULL,
  ip               VARCHAR(64),
  user_agent       VARCHAR(400),
  UNIQUE (contract_id)
);

-- E'tiroz va takliflar
CREATE TABLE IF NOT EXISTS contract_objections (
  id                       SERIAL PRIMARY KEY,
  contract_id              INT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  text                     TEXT NOT NULL CHECK (length(text) BETWEEN 3 AND 4000),
  status                   VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'resolved')),
  admin_reply              TEXT,
  replied_by               BIGINT,
  replied_by_name          VARCHAR(255),
  replied_at               TIMESTAMPTZ,
  replacement_contract_id  INT REFERENCES contracts(id) ON DELETE RESTRICT,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contract_objections_status ON contract_objections(status, created_at DESC);

-- To'lovlar (admin qo'lda qayd qiladi) — faqat INSERT; tuzatish = 'refund' yoki 'adjustment' yozuvi
CREATE TABLE IF NOT EXISTS contract_payments (
  id                SERIAL PRIMARY KEY,
  contract_id       INT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  kind              VARCHAR(20) NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment', 'refund', 'adjustment')),
  amount            BIGINT NOT NULL CHECK (amount <> 0),
  method            VARCHAR(40),
  paid_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  installment_no    INT,
  note              TEXT,
  recorded_by       BIGINT,
  recorded_by_name  VARCHAR(255),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contract_payments_contract ON contract_payments(contract_id);

-- Telefon OTP kodlari (faqat hash saqlanadi)
CREATE TABLE IF NOT EXISTS contract_otp_codes (
  id           SERIAL PRIMARY KEY,
  contract_id  INT NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  phone        VARCHAR(20) NOT NULL,
  purpose      VARCHAR(20) NOT NULL DEFAULT 'accept',
  code_hash    CHAR(64) NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  attempts     INT NOT NULL DEFAULT 0,
  consumed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contract_otp_contract ON contract_otp_codes(contract_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. AUDIT LOG — faqat INSERT, hash zanjiri
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS contract_audit_logs (
  id           BIGSERIAL PRIMARY KEY,
  actor_type   VARCHAR(20) NOT NULL CHECK (actor_type IN ('admin', 'customer', 'system')),
  actor_id     BIGINT,
  actor_name   VARCHAR(255),
  contract_id  INT REFERENCES contracts(id) ON DELETE RESTRICT,
  version_id   INT REFERENCES contract_versions(id) ON DELETE RESTRICT,
  action       VARCHAR(80) NOT NULL,
  details      JSONB NOT NULL DEFAULT '{}',
  ip           VARCHAR(64),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  prev_hash    CHAR(64),
  row_hash     CHAR(64) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contract_audit_contract ON contract_audit_logs(contract_id, id);
CREATE INDEX IF NOT EXISTS idx_contract_audit_version  ON contract_audit_logs(version_id, id);

CREATE OR REPLACE FUNCTION contract_audit_hash(
  p_prev CHAR(64), p_id BIGINT, p_actor_type TEXT, p_actor_id BIGINT, p_contract INT, p_version INT,
  p_action TEXT, p_details JSONB, p_created TIMESTAMPTZ
) RETURNS CHAR(64) LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(
    coalesce(p_prev, '') || '|' || p_id::text || '|' || p_actor_type || '|' || coalesce(p_actor_id::text, '') || '|' ||
    coalesce(p_contract::text, '') || '|' || coalesce(p_version::text, '') || '|' || p_action || '|' ||
    p_details::text || '|' || extract(epoch FROM p_created)::text, 'UTF8')), 'hex')::char(64)
$$;

CREATE OR REPLACE FUNCTION contract_audit_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Zanjir ketma-ketligi uchun bir vaqtda faqat bitta yozuv
  PERFORM pg_advisory_xact_lock(84211701);
  SELECT row_hash INTO NEW.prev_hash FROM contract_audit_logs ORDER BY id DESC LIMIT 1;
  NEW.row_hash := contract_audit_hash(NEW.prev_hash, NEW.id, NEW.actor_type, NEW.actor_id, NEW.contract_id,
                                      NEW.version_id, NEW.action, NEW.details, NEW.created_at);
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_contract_audit_hash ON contract_audit_logs;
CREATE TRIGGER trg_contract_audit_hash BEFORE INSERT ON contract_audit_logs
  FOR EACH ROW EXECUTE FUNCTION contract_audit_before_insert();

-- ---------------------------------------------------------------------------
-- 5. O'ZGARMASLIK TRIGGERLARI
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION contract_block_modify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CONTRACT_IMMUTABLE: % jadvalidagi yozuvni o''zgartirish yoki o''chirish taqiqlangan', TG_TABLE_NAME
    USING ERRCODE = 'P0001';
END $$;

DROP TRIGGER IF EXISTS trg_contract_audit_immutable ON contract_audit_logs;
CREATE TRIGGER trg_contract_audit_immutable BEFORE UPDATE OR DELETE ON contract_audit_logs
  FOR EACH ROW EXECUTE FUNCTION contract_block_modify();
DROP TRIGGER IF EXISTS trg_contract_audit_truncate ON contract_audit_logs;
CREATE TRIGGER trg_contract_audit_truncate BEFORE TRUNCATE ON contract_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION contract_block_modify();

DROP TRIGGER IF EXISTS trg_contract_acceptances_immutable ON contract_acceptances;
CREATE TRIGGER trg_contract_acceptances_immutable BEFORE UPDATE OR DELETE ON contract_acceptances
  FOR EACH ROW EXECUTE FUNCTION contract_block_modify();

DROP TRIGGER IF EXISTS trg_contract_payments_immutable ON contract_payments;
CREATE TRIGGER trg_contract_payments_immutable BEFORE UPDATE OR DELETE ON contract_payments
  FOR EACH ROW EXECUTE FUNCTION contract_block_modify();

DROP TRIGGER IF EXISTS trg_contract_reviews_immutable ON contract_clause_reviews;
CREATE TRIGGER trg_contract_reviews_immutable BEFORE UPDATE OR DELETE ON contract_clause_reviews
  FOR EACH ROW EXECUTE FUNCTION contract_block_modify();

-- Versiya: draftdan keyin matn va shartlar muzlatiladi
CREATE OR REPLACE FUNCTION contract_versions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'CONTRACT_IMMUTABLE: draft bo''lmagan versiyani o''chirib bo''lmaydi' USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'draft' AND (
       NEW.clauses IS DISTINCT FROM OLD.clauses OR NEW.terms IS DISTINCT FROM OLD.terms OR
       NEW.title IS DISTINCT FROM OLD.title OR NEW.template_id IS DISTINCT FROM OLD.template_id OR
       NEW.major IS DISTINCT FROM OLD.major OR NEW.minor IS DISTINCT FROM OLD.minor OR
       NEW.content_hash IS DISTINCT FROM OLD.content_hash OR NEW.parent_version_id IS DISTINCT FROM OLD.parent_version_id
     ) THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: % holatidagi versiya matnini o''zgartirib bo''lmaydi — yangi versiya yarating', OLD.status
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'retired' AND NEW.status <> 'retired' THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: eskirgan versiyani qayta tiklab bo''lmaydi' USING ERRCODE = 'P0001';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_contract_versions_guard ON contract_versions;
CREATE TRIGGER trg_contract_versions_guard BEFORE UPDATE OR DELETE ON contract_versions
  FOR EACH ROW EXECUTE FUNCTION contract_versions_guard();

-- Shartnoma: tasdiqlangandan keyin tarixiy matn, PDF va shartlar o'zgarmaydi
CREATE OR REPLACE FUNCTION contracts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: shartnomani o''chirib bo''lmaydi — bekor qiling' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'accepted' OR OLD.accepted_at IS NOT NULL THEN
    IF NEW.snapshot_json IS DISTINCT FROM OLD.snapshot_json OR NEW.snapshot_text IS DISTINCT FROM OLD.snapshot_text OR
       NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash OR NEW.pdf_bytes IS DISTINCT FROM OLD.pdf_bytes OR
       NEW.pdf_sha256 IS DISTINCT FROM OLD.pdf_sha256 OR NEW.version_id IS DISTINCT FROM OLD.version_id OR
       NEW.template_id IS DISTINCT FROM OLD.template_id OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at OR
       NEW.contract_number IS DISTINCT FROM OLD.contract_number OR NEW.individual_terms IS DISTINCT FROM OLD.individual_terms OR
       NEW.is_test IS DISTINCT FROM OLD.is_test OR NEW.course_title IS DISTINCT FROM OLD.course_title THEN
      RAISE EXCEPTION 'CONTRACT_IMMUTABLE: tasdiqlangan shartnoma matnini o''zgartirib bo''lmaydi' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status NOT IN ('accepted', 'cancelled') THEN
      RAISE EXCEPTION 'CONTRACT_IMMUTABLE: tasdiqlangan shartnoma faqat bekor qilinishi mumkin' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.status = 'cancelled' AND NEW.status <> 'cancelled' THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: bekor qilingan shartnomani qayta tiklab bo''lmaydi' USING ERRCODE = 'P0001';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_contracts_guard ON contracts;
CREATE TRIGGER trg_contracts_guard BEFORE UPDATE OR DELETE ON contracts
  FOR EACH ROW EXECUTE FUNCTION contracts_guard();

-- Ishtirokchi: shartnoma tasdiqlangach shaxsiy ma'lumotlar o'zgarmaydi
-- (faqat user_id / telegram_id bog'lash ruxsat etiladi — Mini App kabinetiga ulash uchun)
CREATE OR REPLACE FUNCTION contract_participants_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_accepted TIMESTAMPTZ;
BEGIN
  SELECT accepted_at INTO v_accepted FROM contracts WHERE id = OLD.contract_id;
  IF TG_OP = 'DELETE' THEN
    IF v_accepted IS NOT NULL THEN
      RAISE EXCEPTION 'CONTRACT_IMMUTABLE: tasdiqlangan shartnoma ishtirokchisini o''chirib bo''lmaydi' USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
  END IF;
  IF v_accepted IS NOT NULL AND (
       NEW.first_name IS DISTINCT FROM OLD.first_name OR NEW.last_name IS DISTINCT FROM OLD.last_name OR
       NEW.birth_date IS DISTINCT FROM OLD.birth_date OR NEW.phone IS DISTINCT FROM OLD.phone OR
       NEW.email IS DISTINCT FROM OLD.email OR NEW.phone_verified_at IS DISTINCT FROM OLD.phone_verified_at OR
       NEW.privacy_consent_at IS DISTINCT FROM OLD.privacy_consent_at OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     ) THEN
    RAISE EXCEPTION 'CONTRACT_IMMUTABLE: tasdiqlangan shartnoma ishtirokchisi ma''lumotlarini o''zgartirib bo''lmaydi' USING ERRCODE = 'P0001';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_contract_participants_guard ON contract_participants;
CREATE TRIGGER trg_contract_participants_guard BEFORE UPDATE OR DELETE ON contract_participants
  FOR EACH ROW EXECUTE FUNCTION contract_participants_guard();

COMMIT;
