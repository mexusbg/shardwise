import { describe, expect, it } from 'vitest'
import { Int32 } from 'mongodb'
import { identityLostAt } from '@shared/resultSource'

describe('documents of a pipeline result that can be edited', () => {
  it.each([
    [[]],
    [[{ $match: { _id: 1 } }, { $sort: { a: 1 } }, { $limit: 5 }]],
    [[{ $project: { a: 1 } }]],
    [[{ $project: { _id: 1, 'x._id': 0 } }]],
    [[{ $project: { _id: new Int32(1), a: 1 } }]],
    [[{ $addFields: { total: { $sum: '$_id' }, 'x._id': 1 } }]],
    [[{ $unset: ['a', 'b._id'] }]],
    [[{ $lookup: { from: 'x', as: 'x' } }, { $unwind: '$x' }]],
    [[{ $unwind: { path: '$items', includeArrayIndex: 'i' } }]],
    [[{ $setWindowFields: { output: { n: { $sum: 1 } } } }]]
  ])('%j keeps them', (p) => expect(identityLostAt(p)).toBeNull())
  it.each([
    ['$group', [{ $match: {} }, { $group: { _id: '$a' } }]],
    ['$project', [{ $project: { _id: 0 } }]],
    ['$project', [{ $project: { _id: new Int32(0) } }]],
    ['$project', [{ $project: { _id: '$other' } }]],
    ['$project', [{ $project: { _id: { a: 1 } } }]],
    ['$project', [{ $project: { '_id.a': 1 } }]],
    ['$set', [{ $set: { _id: 1 } }]],
    ['$addFields', [{ $addFields: { '_id.a': 1 } }]],
    ['$unset', [{ $unset: '_id' }]],
    ['$unwind', [{ $unwind: '$_id' }]],
    ['$lookup', [{ $lookup: { from: 'x', as: '_id' } }]],
    ['$replaceRoot', [{ $replaceRoot: { newRoot: '$a' } }]],
    ['$unionWith', [{ $unionWith: 'x' }]],
    ['$redact', [{ $redact: '$$KEEP' }]],
    ['$future', [{ $future: {} }]]
  ])('%s does not', (op, p) => expect(identityLostAt(p)).toBe(op))
})
