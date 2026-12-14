import assert from 'node:assert/strict'
import test from 'node:test'
import { bookingDateRangesOverlap, canTransitionBooking } from './bookingService'

test('pending can be accepted into held', () => assert.equal(canTransitionBooking('pending', 'held'), true))
test('held can become active after both check-in acts', () => assert.equal(canTransitionBooking('held', 'active'), true))
test('active can become checked_out after both check-out acts', () => assert.equal(canTransitionBooking('active', 'checked_out'), true))
test('checked_out can be completed after deposit settlement', () => assert.equal(canTransitionBooking('checked_out', 'completed'), true))
test('pending can be cancelled', () => assert.equal(canTransitionBooking('pending', 'cancelled'), true))
test('held can be cancelled', () => assert.equal(canTransitionBooking('held', 'cancelled'), true))
test('active can be disputed', () => assert.equal(canTransitionBooking('active', 'disputed'), true))
test('dispute can be resolved back to active', () => assert.equal(canTransitionBooking('disputed', 'active'), true))
test('completed cannot return to active', () => assert.equal(canTransitionBooking('completed', 'active'), false))
test('unknown status cannot transition', () => assert.equal(canTransitionBooking('unknown', 'active'), false))
test('overlapping booking ranges are detected', () => assert.equal(bookingDateRangesOverlap('2026-12-10', '2026-12-15', '2026-12-14', '2026-12-18'), true))
test('adjacent booking ranges do not overlap', () => assert.equal(bookingDateRangesOverlap('2026-12-10', '2026-12-15', '2026-12-15', '2026-12-18'), false))
test('separated booking ranges do not overlap', () => assert.equal(bookingDateRangesOverlap('2026-12-10', '2026-12-12', '2026-12-15', '2026-12-18'), false))
