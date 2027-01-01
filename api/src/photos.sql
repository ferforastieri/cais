CREATE TABLE IF NOT EXISTS photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    path TEXT NOT NULL,
    stamp TEXT NOT NULL DEFAULT '',
    seen TEXT NOT NULL DEFAULT '',
    remote_id TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    video INTEGER NOT NULL DEFAULT 0,
    taken TEXT NOT NULL,
    visible INTEGER NOT NULL DEFAULT 0 CHECK(visible IN (0,1)),
    UNIQUE(owner,source,path),
    UNIQUE(owner,id)
) STRICT;
CREATE INDEX IF NOT EXISTS photos_timeline ON photos(owner,taken DESC,id DESC) WHERE visible=1;

CREATE INDEX IF NOT EXISTS photo_remote ON photos(owner,source,remote_id);
CREATE TABLE IF NOT EXISTS albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    folded TEXT NOT NULL DEFAULT '',
    cover INTEGER,
    origin TEXT,
    description TEXT,
    UNIQUE(owner,origin),
    UNIQUE(owner,id)
) STRICT;
CREATE INDEX IF NOT EXISTS album_titles ON albums(folded,id);
CREATE TABLE IF NOT EXISTS album_items (
    owner INTEGER NOT NULL,
    album INTEGER NOT NULL,
    photo INTEGER NOT NULL,
    PRIMARY KEY(album,photo),
    FOREIGN KEY(owner,album) REFERENCES albums(owner,id) ON DELETE CASCADE,
    FOREIGN KEY(owner,photo) REFERENCES photos(owner,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS photo_links ON album_items(photo,album);
CREATE TABLE IF NOT EXISTS album_readers (
    album INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    reader INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(album,reader)
) STRICT;
CREATE INDEX IF NOT EXISTS received_albums ON album_readers(reader,album);
CREATE VIEW IF NOT EXISTS album_access AS
    SELECT id AS album, owner AS viewer FROM albums
    UNION ALL SELECT album,reader FROM album_readers;
