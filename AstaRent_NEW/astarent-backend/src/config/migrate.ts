import pool from './database'

const migrate = async () => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        phone VARCHAR(50),
        avatar VARCHAR(500),
        role VARCHAR(20) NOT NULL CHECK (role IN ('tenant', 'landlord')),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `)

    // Moderators are created by an administrator/seed, never by public signup.
    await client.query(`
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('tenant', 'landlord', 'moderator'));
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS listings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title VARCHAR(500) NOT NULL,
        description TEXT,
        price INTEGER NOT NULL,
        district VARCHAR(100) NOT NULL,
        address VARCHAR(500) NOT NULL,
        rooms VARCHAR(20) NOT NULL,
        floor INTEGER DEFAULT 1,
        total_floors INTEGER DEFAULT 9,
        area DECIMAL(8,2) NOT NULL,
        amenities JSONB DEFAULT '{}',
        photos TEXT[] DEFAULT '{}',
        landlord_id UUID REFERENCES users(id) ON DELETE CASCADE,
        views_count INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `)

    await client.query(`ALTER TABLE listings ADD COLUMN IF NOT EXISTS deposit_amount INTEGER NOT NULL DEFAULT 0 CHECK (deposit_amount >= 0)`)

    await client.query(`
      CREATE TABLE IF NOT EXISTS favorites (
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        listing_id UUID REFERENCES listings(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (user_id, listing_id)
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS chats (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        listing_id UUID REFERENCES listings(id) ON DELETE SET NULL,
        tenant_id UUID REFERENCES users(id) ON DELETE CASCADE,
        landlord_id UUID REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (listing_id, tenant_id, landlord_id)
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        chat_id UUID REFERENCES chats(id) ON DELETE CASCADE,
        sender_id UUID REFERENCES users(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        is_read BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS listing_calendar_entries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
        created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        guest_id UUID REFERENCES users(id) ON DELETE SET NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        kind VARCHAR(20) NOT NULL CHECK (kind IN ('hold', 'booking', 'owner_block', 'ical')),
        status VARCHAR(20) NOT NULL CHECK (status IN ('active', 'confirmed', 'expired', 'cancelled')),
        hold_expires_at TIMESTAMPTZ,
        external_uid VARCHAR(255),
        summary VARCHAR(500),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (end_date > start_date),
        CHECK (
          (kind = 'hold' AND hold_expires_at IS NOT NULL AND guest_id IS NOT NULL)
          OR (kind <> 'hold' AND hold_expires_at IS NULL)
        )
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS listing_calendar_feeds (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
        owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        feed_url TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_synced_at TIMESTAMPTZ,
        last_error VARCHAR(1000),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (listing_id, feed_url)
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS bookings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE RESTRICT,
        tenant_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        landlord_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        total_price INTEGER NOT NULL DEFAULT 0 CHECK (total_price >= 0),
        status VARCHAR(20) NOT NULL CHECK (status IN ('pending', 'held', 'active', 'checked_out', 'completed', 'cancelled', 'disputed')),
        deposit_amount INTEGER NOT NULL DEFAULT 0 CHECK (deposit_amount >= 0),
        deposit_status VARCHAR(20) NOT NULL DEFAULT 'not_required' CHECK (deposit_status IN ('not_required', 'held', 'returned', 'retained')),
        hold_expires_at TIMESTAMPTZ,
        deposit_return_due_at TIMESTAMPTZ,
        reviews_publish_at TIMESTAMPTZ,
        dispute_reason TEXT,
        dispute_previous_status VARCHAR(20),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (end_date > start_date)
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS booking_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
        event_type VARCHAR(40) NOT NULL,
        from_status VARCHAR(20),
        to_status VARCHAR(20),
        details JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS booking_acts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        act_type VARCHAR(20) NOT NULL CHECK (act_type IN ('checkin', 'checkout')),
        submitted_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (booking_id, act_type, submitted_by)
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS booking_act_rooms (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        act_id UUID NOT NULL REFERENCES booking_acts(id) ON DELETE CASCADE,
        room_name VARCHAR(100) NOT NULL,
        condition VARCHAR(500) NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        photos TEXT[] NOT NULL,
        UNIQUE (act_id, room_name),
        CHECK (cardinality(photos) > 0)
      )
    `)

    await client.query(`
      CREATE TABLE IF NOT EXISTS booking_reviews (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        author_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        target_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment VARCHAR(2000) NOT NULL DEFAULT '',
        is_published BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (author_id <> target_id),
        UNIQUE (booking_id, author_id, target_id)
      )
    `)

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_listings_landlord ON listings(landlord_id);
      CREATE INDEX IF NOT EXISTS idx_listings_district ON listings(district);
      CREATE INDEX IF NOT EXISTS idx_listings_price ON listings(price);
      CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id);
      CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
      CREATE INDEX IF NOT EXISTS idx_calendar_listing_dates ON listing_calendar_entries(listing_id, start_date, end_date);
      CREATE INDEX IF NOT EXISTS idx_calendar_active_holds ON listing_calendar_entries(listing_id, hold_expires_at) WHERE kind = 'hold' AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_calendar_feeds_enabled ON listing_calendar_feeds(enabled, updated_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_external_uid ON listing_calendar_entries(listing_id, external_uid) WHERE external_uid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bookings_tenant ON bookings(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bookings_landlord ON bookings(landlord_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bookings_overlap ON bookings(listing_id, start_date, end_date) WHERE status NOT IN ('cancelled', 'completed');
      CREATE INDEX IF NOT EXISTS idx_booking_events_timeline ON booking_events(booking_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_booking_reviews_publish ON booking_reviews(is_published, booking_id);
    `)

    await client.query('COMMIT')
    console.log('Migration completed successfully')
  } catch (err) {
    await client.query('ROLLBACK')
    console.error('Migration failed:', err)
    throw err
  } finally {
    client.release()
  }
}

migrate()
  .then(() => process.exit(0))
  .catch(() => process.exit(1))
