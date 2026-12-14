import dotenv from 'dotenv'
dotenv.config()

import bcrypt from 'bcryptjs'
import pool from './database'

const run = async () => {
  const password = process.env.SEED_DEMO_PASSWORD
  if (!password || password.length < 12) {
    throw new Error('Укажите SEED_DEMO_PASSWORD длиной не меньше 12 символов в локальном .env')
  }
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SEED !== 'true') {
    throw new Error('Seed остановлен в production. Для осознанного демо-наполнения задайте ALLOW_DEMO_SEED=true')
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const passwordHash = await bcrypt.hash(password, 12)
    const users = [
      { name: 'Demo Tenant', email: 'demo-tenant@astarent.local', role: 'tenant' },
      { name: 'Demo Landlord', email: 'demo-landlord@astarent.local', role: 'landlord' },
      { name: 'Demo Moderator', email: 'demo-moderator@astarent.local', role: 'moderator' },
    ]
    const created: Record<string, string> = {}
    for (const user of users) {
      const { rows } = await client.query(
        `INSERT INTO users (name, email, password, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, password = EXCLUDED.password, role = EXCLUDED.role, updated_at = NOW()
         RETURNING id`,
        [user.name, user.email, passwordHash, user.role]
      )
      created[user.role] = rows[0].id
    }

    const listings = [
      { title: 'Demo · Квартира у Байтерека', district: 'Есиль', address: 'проспект Достык, 1', price: 25000, deposit: 50000, rooms: '2', area: 55 },
      { title: 'Demo · Студия рядом с центром', district: 'Алматы', address: 'улица Сыганак, 20', price: 18000, deposit: 0, rooms: 'studio', area: 32 },
    ]
    for (const listing of listings) {
      await client.query(
        `INSERT INTO listings (title, description, price, deposit_amount, district, address, rooms, floor, total_floors, area, amenities, photos, landlord_id)
         SELECT $1, $2, $3, $4, $5, $6, $7, 5, 12, $8, $9::jsonb, ARRAY[]::text[], $10
         WHERE NOT EXISTS (SELECT 1 FROM listings WHERE landlord_id = $10 AND title = $1)`,
        [listing.title, 'Демонстрационное объявление для проверки календаря и сценария бронирования.', listing.price, listing.deposit,
          listing.district, listing.address, listing.rooms, listing.area,
          JSON.stringify({ wifi: true, furniture: true, washer: true, fridge: true, ac: false, balcony: true, parking: false }), created.landlord]
      )
    }
    await client.query('COMMIT')
    console.log('Демо-данные созданы. Учётные записи: demo-tenant@astarent.local, demo-landlord@astarent.local, demo-moderator@astarent.local')
    console.log('Пароль для всех трёх учётных записей задан в SEED_DEMO_PASSWORD и не выводится в журнал.')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
    await pool.end()
  }
}

run().catch(error => {
  console.error('Seed failed:', error)
  process.exitCode = 1
})

