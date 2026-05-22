CREATE TABLE IF NOT EXISTS "nsdap_members" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT,
  "membership_number" INTEGER NOT NULL,
  "surname" TEXT NOT NULL,
  "given_name" TEXT NOT NULL,
  "profession" TEXT,
  "birth_date" TEXT,
  "birth_place" TEXT,
  "admission_date" TEXT,
  "application_date" TEXT,
  "readmission_requested_at" TEXT,
  "readmission_approved_at" TEXT,
  "resignation_date" TEXT,
  "membership_deleted_at" TEXT,
  "expulsion_date" TEXT,
  "annulled_at" TEXT,
  "struck_off_reason" TEXT,
  "withdrawn_at" TEXT,
  "wehrmacht_departure_at" TEXT,
  "arrival_from" TEXT,
  "died_at" TEXT,
  "remarks" TEXT,
  "residence" TEXT,
  "local_group" TEXT,
  "source_raw" TEXT,
  "nara_source" TEXT,
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS "nsdap_members_membership_number_unique" ON "nsdap_members" ("membership_number");
CREATE INDEX IF NOT EXISTS "nsdap_members_surname_given_index" ON "nsdap_members" ("surname", "given_name");
CREATE INDEX IF NOT EXISTS "nsdap_members_birth_place_index" ON "nsdap_members" ("birth_place");
