CREATE TABLE handoff_revision (
  note_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  tag TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (note_id, revision)
) WITHOUT ROWID;
