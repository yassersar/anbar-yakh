-- Independent database schema for the warehouse (anbar) workflow.
-- Target: PostgreSQL. All data previously kept in Google Sheets and
-- n8n data tables lives here.

-- Warehouses (انبارها)
CREATE TABLE IF NOT EXISTS warehouses (
    name        TEXT PRIMARY KEY
);

-- Stock per warehouse and item (موجودی انبار)
CREATE TABLE IF NOT EXISTS warehouse_stock (
    warehouse   TEXT NOT NULL REFERENCES warehouses(name) ON UPDATE CASCADE,
    item        TEXT NOT NULL,
    quantity    NUMERIC NOT NULL DEFAULT 0,
    unit        TEXT NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (warehouse, item)
);

-- Mokab quota (سهمیه موکب‌ها) - replaces sheet "فرم سهمیه موکبها"
CREATE TABLE IF NOT EXISTS mokab_quotas (
    code          TEXT PRIMARY KEY,
    ice_quota     NUMERIC NOT NULL DEFAULT 0,
    gasoil_quota  NUMERIC NOT NULL DEFAULT 0,
    flour_quota   NUMERIC NOT NULL DEFAULT 0,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Request log (ثبت درخواست‌ها) - replaces sheet "sheet1"
CREATE TABLE IF NOT EXISTS request_log (
    id             SERIAL PRIMARY KEY,
    submitted_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    operation_type TEXT,
    warehouse      TEXT NOT NULL REFERENCES warehouses(name),
    mokab_code     TEXT REFERENCES mokab_quotas(code),
    receiver       TEXT NOT NULL,
    manager_name   TEXT,
    ice_qty        NUMERIC,
    gasoil_qty     NUMERIC,
    flour_qty      NUMERIC,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_request_log_warehouse ON request_log(warehouse);
CREATE INDEX IF NOT EXISTS idx_request_log_mokab ON request_log(mokab_code);
CREATE INDEX IF NOT EXISTS idx_request_log_submitted ON request_log(submitted_at);
