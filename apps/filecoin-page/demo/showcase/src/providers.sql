-- Providers that returned a verified block in the last hour, fastest first.
SELECT origin, count(*) AS blocks, avg(first_byte_ms) AS first_byte
FROM retrievals
WHERE verified AND at > now() - interval '1 hour'
GROUP BY origin
ORDER BY first_byte;
