-- Earlier mileage items already store the eligible distance, with no commute deduction.
ALTER TABLE c_items ADD COLUMN gross_distance_hundredths INTEGER;
ALTER TABLE c_items ADD COLUMN commute_distance_hundredths INTEGER;
