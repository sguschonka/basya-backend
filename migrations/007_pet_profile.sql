ALTER TABLE pets
  ADD COLUMN breed text CHECK (length(breed) BETWEEN 1 AND 100),
  ADD COLUMN sex text CHECK (sex IN ('male','female'));
