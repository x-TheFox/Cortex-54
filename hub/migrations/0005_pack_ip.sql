-- audit SAV-HUB-008: packs were limited per agent key only, and keys are free; limit by network address too
ALTER TABLE packs ADD COLUMN ip TEXT;
CREATE INDEX IF NOT EXISTS packs_ip ON packs(ip, created_at);
