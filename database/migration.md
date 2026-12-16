# Moving the workflow from Google Sheets to the independent database

Replace the Google Sheets nodes (and optionally the n8n data table nodes) with
Postgres nodes that use the schema in `schema.sql`. Create one Postgres
credential in n8n and select it in every node below.

## Node: خواندن سهمیه موکب (was Google Sheets lookup)

Type: Postgres, operation "Execute Query", typeVersion 2.5.

Query:
```sql
SELECT code AS "کد موکب",
       ice_quota AS "یخ",
       gasoil_quota AS "گازوئیل",
       flour_quota AS "آرد"
FROM mokab_quotas
WHERE code = $1;
```
Query Parameters: `={{ $json['کد موکب'] }}`
Keep `alwaysOutputData: true`.

The column aliases keep the code node unchanged (it reads q['کد موکب'], q['یخ'], ...).

## Node: خواندن موجودی انبار (was n8n data table)

Type: Postgres, operation "Execute Query".

Query:
```sql
SELECT warehouse, item, quantity, unit
FROM warehouse_stock
WHERE warehouse = $1;
```
Query Parameters: `={{ $('فرم ثبت درخواست انبار').first().json['نام انبار'] }}`
Keep `alwaysOutputData: true`.

## Node: به‌روزرسانی موجودی (was n8n data table update)

Type: Postgres, operation "Execute Query".

Query:
```sql
UPDATE warehouse_stock
SET quantity = $1, updated_at = now()
WHERE warehouse = $2 AND item = $3;
```
Query Parameters: `={{ $json.u.after }},{{ $json.u.warehouse }},{{ $json.u.item }}`

## Node: ثبت همه کالاها در Google Sheets (rename to ثبت درخواست در پایگاه داده)

Type: Postgres, operation "Execute Query", `executeOnce: true`.

Query:
```sql
INSERT INTO request_log
  (submitted_at, operation_type, warehouse, mokab_code, receiver, manager_name,
   ice_qty, gasoil_qty, flour_qty)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);
```
Query Parameters:
`={{ $('فرم ثبت درخواست انبار').first().json.submittedAt }},{{ $('محاسبه سهمیه').first().json.op }},{{ $('فرم ثبت درخواست انبار').first().json['نام انبار'] }},{{ $('فرم ثبت درخواست انبار').first().json['کد موکب'] }},{{ $('فرم ثبت درخواست انبار').first().json['دریافت کننده'] }},{{ $('فرم ثبت درخواست انبار').first().json['مسئول انبار'] }},{{ $('فرم ثبت درخواست انبار').first().json['قالب'] }},{{ $('فرم ثبت درخواست انبار').first().json['لیتر'] }},{{ $('فرم ثبت درخواست انبار').first().json['گونی'] }}`

## Removals

- Delete the two Google Sheets nodes and their credential reference.
- Update the node group "ثبت و به‌روزرسانی" description if desired.
- Update connection keys if you rename the insert node.

## Data migration

1. Run `schema.sql` then `seed.sql`.
2. Copy rows from sheet "فرم سهمیه موکبها" into `mokab_quotas`.
3. Copy rows from n8n data table `anbar_mojoodi` into `warehouse_stock`.
4. (Optional) Copy history from sheet "sheet1" into `request_log`.
