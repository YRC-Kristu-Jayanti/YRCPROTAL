-- Legacy institutional rows may point at a volunteer that is being deleted.
-- Keep those rows and their file references without introducing a certificate feature.
ALTER TABLE certificates
  ALTER COLUMN volunteer_id DROP NOT NULL;

ALTER TABLE certificates
  DROP CONSTRAINT certificates_volunteer_id_fkey,
  ADD CONSTRAINT certificates_volunteer_id_fkey
    FOREIGN KEY (volunteer_id) REFERENCES volunteers(id) ON DELETE SET NULL;
