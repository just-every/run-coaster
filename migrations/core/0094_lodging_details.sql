ALTER TABLE c_items ADD COLUMN lodging TEXT CHECK (lodging IS NULL OR json_valid(lodging));
