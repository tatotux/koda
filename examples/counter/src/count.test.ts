import {test} from 'node:test'
import assert from 'node:assert/strict'
import {count} from './count.ts'
test('empty',()=>assert.equal(count([]),0))
