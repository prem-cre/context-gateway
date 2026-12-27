-- A made-up clinic, in a schema of its own, with camelCase names. Every person here is invented.
CREATE SCHEMA clinic;
CREATE TABLE clinic."Doctors" (id uuid PRIMARY KEY, "fullName" text NOT NULL, login text NOT NULL UNIQUE, specialty text NOT NULL);
CREATE TABLE clinic."Patients" (id uuid PRIMARY KEY, "fullName" text NOT NULL, mrn text NOT NULL UNIQUE, "dateOfBirth" date NOT NULL, "primaryDoctorId" uuid REFERENCES clinic."Doctors" (id), ssn text);
CREATE TABLE clinic."Appointments" (id uuid PRIMARY KEY, "patientId" uuid NOT NULL REFERENCES clinic."Patients" (id), "doctorId" uuid NOT NULL, reason text NOT NULL, status text NOT NULL, "scheduledFor" timestamp NOT NULL);
CREATE TABLE clinic."Prescriptions" (id uuid PRIMARY KEY, "patientId" uuid NOT NULL REFERENCES clinic."Patients" (id), medicine text NOT NULL, "isRepeat" boolean NOT NULL, "prescribedOn" date NOT NULL);
INSERT INTO clinic."Doctors" VALUES ('00000000-0000-4000-8000-0000000000d1', 'Noor Rahimi', 'noor', 'cardiology'), ('00000000-0000-4000-8000-0000000000d2', 'Pavel Dvorak', 'pavel', 'dermatology');
INSERT INTO clinic."Patients" VALUES
  ('00000000-0000-4000-8000-0000000000a1', 'Alice Moreau', 'MR-501', '1961-03-09', '00000000-0000-4000-8000-0000000000d1', '000-00-0001'),
  ('00000000-0000-4000-8000-0000000000a2', 'Bruno Costa', 'MR-502', '1984-07-21', '00000000-0000-4000-8000-0000000000d1', '000-00-0002'),
  ('00000000-0000-4000-8000-0000000000a3', 'Chloe Tan', 'MR-503', '1999-11-30', '00000000-0000-4000-8000-0000000000d2', '000-00-0003');
INSERT INTO clinic."Appointments" VALUES
  ('00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000d1', 'Chest pain follow-up', 'booked', '2026-12-15 09:00'),
  ('00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000d1', 'Blood pressure review', 'booked', '2026-12-16 10:00'),
  ('00000000-0000-4000-8000-0000000000b3', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000d1', 'Stress test', 'completed', '2026-11-20 11:00'),
  ('00000000-0000-4000-8000-0000000000b4', '00000000-0000-4000-8000-0000000000a3', '00000000-0000-4000-8000-0000000000d2', 'Rash on forearm', 'booked', '2026-12-15 14:00'),
  ('00000000-0000-4000-8000-0000000000b5', '00000000-0000-4000-8000-0000000000a3', '00000000-0000-4000-8000-0000000000d2', 'Mole check', 'cancelled', '2026-12-01 14:30');
INSERT INTO clinic."Prescriptions" VALUES
  ('00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000a1', 'Bisoprolol 2.5 mg', true, '2026-11-20'),
  ('00000000-0000-4000-8000-0000000000c2', '00000000-0000-4000-8000-0000000000a2', 'Amlodipine 5 mg', true, '2026-10-02'),
  ('00000000-0000-4000-8000-0000000000c3', '00000000-0000-4000-8000-0000000000a3', 'Hydrocortisone cream', false, '2026-12-01');
