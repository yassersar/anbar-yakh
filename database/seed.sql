-- Seed data for the independent warehouse database.

INSERT INTO warehouses (name) VALUES
  ('حشمت خان'),
  ('خیابان 202'),
  ('عمود نزدیک')
ON CONFLICT (name) DO NOTHING;

-- Create a zero stock row for every warehouse/item pair.
INSERT INTO warehouse_stock (warehouse, item, quantity, unit)
SELECT w.name, i.name, 0, i.unit
FROM warehouses w CROSS JOIN items i
ON CONFLICT (warehouse, item) DO NOTHING;

-- Mokab quotas are not seeded here; import them from the old sheet
-- "فرم سهمیه موکبها" into mokab_quotas (code, ice_quota, gasoil_quota, flour_quota).
