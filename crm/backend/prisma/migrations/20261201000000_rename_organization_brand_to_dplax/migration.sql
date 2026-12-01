-- Rename the old brand only for organizations still using it as their full name.
-- Preserve custom slogans and copyright notices, including references to partners.
WITH legacy AS (
  SELECT '((BĐS|BDS|Bất động sản)[[:space:]]+)?HS[[:space:]-]*Holding'::text AS brand
)
UPDATE organizations
SET name = 'DPLAX',
    copyright = CASE
      WHEN copyright ~* ('^© [0-9]{4} ' || legacy.brand || '$')
        THEN left(copyright, 7) || 'DPLAX'
      ELSE copyright
    END,
    updated_at = CURRENT_TIMESTAMP
FROM legacy
WHERE btrim(name) ~* ('^' || legacy.brand || '$');
