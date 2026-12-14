import { describe, test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { silentRenderer } from './helpers/silent-renderer.js';

// Shared mockApi object
const mockApi = {
    members: {
        browse: mock.fn(),
        edit: mock.fn(),
    },
};

const mockParseCSV = mock.fn();
const mockGetTiers = mock.fn();

// Mock bluebird to use native Promise — avoids V8 structured clone
// serialization issues with bluebird promise objects in node:test IPC
const NativePromise = Promise;
NativePromise.mapSeries = async (arr, fn) => {
    const results = [];
    for (let i = 0; i < arr.length; i++) {
        results.push(await fn(arr[i], i));
    }
    return results;
};
NativePromise.delay = (ms) => new NativePromise((resolve) => setTimeout(resolve, ms));
mock.module('bluebird', {
    defaultExport: NativePromise,
});

mock.module('@tryghost/mg-fs-utils', {
    defaultExport: {
        csv: {
            parseCSV: mockParseCSV,
        },
    },
});

mock.module('@tryghost/admin-api', {
    defaultExport: function GhostAdminAPI() {
        return mockApi;
    },
});

mock.module('../lib/admin-api-call.js', {
    namedExports: { getTiers: mockGetTiers },
});

// Mock @tryghost/errors to avoid serialization issues with custom error classes
// in the node:test child process IPC
class MockInternalServerError extends Error {
    constructor({ message, context }) {
        super(message);
        this.context = context;
    }
}
mock.module('@tryghost/errors', {
    defaultExport: {
        InternalServerError: MockInternalServerError,
        ValidationError: MockInternalServerError,
    },
});

describe('add-member-comp-from-csv', () => {
    let addMemberCompFromCsv;

    before(async () => {
        addMemberCompFromCsv = (await import('../tasks/add-member-comp-from-csv.js')).default;
    });

    beforeEach(() => {
        mockApi.members.browse.mock.resetCalls();
        mockApi.members.edit.mock.resetCalls();
        mockParseCSV.mock.resetCalls();
        mockGetTiers.mock.resetCalls();
    });

    test('should successfully process valid CSV rows', async () => {
        const csvData = [
            { email: 'test1@example.com', expireAt: '2024-12-31', tierName: 'Premium' },
            { email: 'test2@example.com', expireAt: '2024-12-31', tierName: 'Basic' },
        ];
        mockParseCSV.mock.mockImplementation(() => Promise.resolve(csvData));

        mockApi.members.browse.mock.mockImplementation(({ filter }) => {
            if (filter === 'email:test1@example.com') {
                return Promise.resolve([{ id: '1', email: 'test1@example.com' }]);
            }
            if (filter === 'email:test2@example.com') {
                return Promise.resolve([{ id: '2', email: 'test2@example.com' }]);
            }
            return Promise.resolve([]);
        });

        const tiers = [
            { id: 'tier1', name: 'Premium' },
            { id: 'tier2', name: 'Basic' },
        ];
        mockGetTiers.mock.mockImplementation(() => Promise.resolve(tiers));

        mockApi.members.edit.mock.mockImplementation(({ id }) => {
            return Promise.resolve({
                id,
                email: id === '1' ? 'test1@example.com' : 'test2@example.com',
                tiers: [
                    { id: id === '1' ? 'tier1' : 'tier2', name: id === '1' ? 'Premium' : 'Basic' },
                ],
            });
        });

        const task = addMemberCompFromCsv.getTaskRunner({
            ...silentRenderer,
            apiURL: 'http://localhost:2368',
            adminAPIKey: 'test-key',
            csvPath: 'test.csv',
        });

        await task.run();

        assert.strictEqual(mockApi.members.browse.mock.callCount(), 2);
        assert.strictEqual(mockApi.members.edit.mock.callCount(), 2);
    });

    test('should handle missing members', async () => {
        const csvData = [
            { email: 'nonexistent@example.com', expireAt: '2024-12-31', tierName: 'Premium' },
        ];
        mockParseCSV.mock.mockImplementation(() => Promise.resolve(csvData));

        mockApi.members.browse.mock.mockImplementation(() => Promise.resolve([]));

        const task = addMemberCompFromCsv.getTaskRunner({
            ...silentRenderer,
            apiURL: 'http://localhost:2368',
            adminAPIKey: 'test-key',
            csvPath: 'test.csv',
        });

        await assert.rejects(task.run(), /Failed to process some rows/);
    });

    test('should handle missing tiers', async () => {
        const csvData = [
            { email: 'test@example.com', expireAt: '2024-12-31', tierName: 'NonexistentTier' },
        ];
        mockParseCSV.mock.mockImplementation(() => Promise.resolve(csvData));

        mockApi.members.browse.mock.mockImplementation(() =>
            Promise.resolve([{ id: '1', email: 'test@example.com' }]),
        );

        const tiers = [{ id: 'tier1', name: 'Premium' }];
        mockGetTiers.mock.mockImplementation(() => Promise.resolve(tiers));

        const task = addMemberCompFromCsv.getTaskRunner({
            ...silentRenderer,
            apiURL: 'http://localhost:2368',
            adminAPIKey: 'test-key',
            csvPath: 'test.csv',
        });

        await assert.rejects(task.run(), /Failed to process some rows/);
    });

    test('should handle API errors', async () => {
        const csvData = [
            { email: 'test@example.com', expireAt: '2024-12-31', tierName: 'Premium' },
        ];
        mockParseCSV.mock.mockImplementation(() => Promise.resolve(csvData));

        mockApi.members.browse.mock.mockImplementation(() =>
            Promise.resolve([{ id: '1', email: 'test@example.com' }]),
        );

        const tiers = [{ id: 'tier1', name: 'Premium' }];
        mockGetTiers.mock.mockImplementation(() => Promise.resolve(tiers));

        const validationError = new MockInternalServerError({
            message: 'Invalid data',
            context: 'The provided data is invalid',
        });
        mockApi.members.edit.mock.mockImplementation(() => Promise.reject(validationError));

        const task = addMemberCompFromCsv.getTaskRunner({
            ...silentRenderer,
            apiURL: 'http://localhost:2368',
            adminAPIKey: 'test-key',
            csvPath: 'test.csv',
        });

        await assert.rejects(task.run(), /Failed to process some rows/);
    });

    const runWith = (csvData, options = {}) => {
        mockParseCSV.mock.mockImplementation(() => Promise.resolve(csvData));
        mockApi.members.browse.mock.mockImplementation(() =>
            Promise.resolve([{ id: '1', email: 'test@example.com' }]),
        );
        mockGetTiers.mock.mockImplementation(() =>
            Promise.resolve([
                { id: 'free', name: 'Free', slug: 'free', type: 'free', active: true },
                { id: 'tier1', name: 'Premium', slug: 'premium', type: 'paid', active: true },
            ]),
        );
        mockApi.members.edit.mock.mockImplementation(({ id }) => Promise.resolve({ id }));

        return addMemberCompFromCsv
            .getTaskRunner({
                ...silentRenderer,
                apiURL: 'http://localhost:2368',
                adminAPIKey: 'test-key',
                csvPath: 'test.csv',
                delayBetweenCalls: 0,
                ...options,
            })
            .run();
    };

    test('should use the expiry date from the note and --tierName', async () => {
        await runWith(
            [
                {
                    email: 'test@example.com',
                    note: 'Substack expiry date: 2027-12-02T15:31:31.000Z',
                },
            ],
            { tierName: 'Premium' },
        );

        assert.strictEqual(
            mockApi.members.browse.mock.calls[0].arguments[0].filter,
            'email:test@example.com',
        );
        assert.deepStrictEqual(mockApi.members.edit.mock.calls[0].arguments[0], {
            id: '1',
            tiers: [{ id: 'tier1', expiry_at: '2027-12-02T15:31:31.000Z' }],
        });
    });

    test('should prefer expireAt over the note', async () => {
        await runWith([
            {
                email: 'test@example.com',
                expireAt: '2030-01-01',
                tierName: 'Premium',
                note: 'Substack expiry date: 2027-12-02T15:31:31.000Z',
            },
        ]);

        assert.strictEqual(
            mockApi.members.edit.mock.calls[0].arguments[0].tiers[0].expiry_at,
            '2030-01-01',
        );
    });

    test('should fail rows where the note has no date', async () => {
        await assert.rejects(
            runWith([{ email: 'test@example.com', tierName: 'Premium', note: 'VIP reader' }]),
            /Failed to process some rows/,
        );
        assert.strictEqual(mockApi.members.edit.mock.callCount(), 0);
    });

    test('should use the default tier when no tier name is set', async () => {
        await runWith([{ email: 'test@example.com', expireAt: '2030-01-01' }]);

        assert.deepStrictEqual(mockApi.members.edit.mock.calls[0].arguments[0], {
            id: '1',
            tiers: [{ id: 'tier1', expiry_at: '2030-01-01' }],
        });
    });

    test('should fail rows with no tier name when the default tier is ambiguous', async () => {
        const run = runWith([{ email: 'test@example.com', expireAt: '2030-01-01' }]);
        mockGetTiers.mock.mockImplementation(() =>
            Promise.resolve([
                { id: 'tier1', name: 'Premium', slug: 'premium', type: 'paid', active: true },
                { id: 'tier2', name: 'Gold', slug: 'gold', type: 'paid', active: true },
            ]),
        );

        await assert.rejects(run, /Failed to process some rows/);
        assert.strictEqual(mockApi.members.edit.mock.callCount(), 0);
    });

    test('getDefaultTier', () => {
        const { getDefaultTier } = addMemberCompFromCsv;
        const free = { id: 'free', slug: 'free', type: 'free', active: true };
        const original = { id: 'a', slug: 'default-product', type: 'paid', active: true };
        const gold = { id: 'b', slug: 'gold', type: 'paid', active: true };
        const archived = { id: 'c', slug: 'old', type: 'paid', active: false };

        assert.strictEqual(getDefaultTier([free, gold, archived]), gold);
        assert.strictEqual(getDefaultTier([free, gold, original]), original);
        assert.strictEqual(getDefaultTier([free, gold, { ...gold, id: 'd' }]), undefined);
        assert.strictEqual(getDefaultTier([free]), undefined);
    });

    test('should auto-detect a differently named email column', async () => {
        await runWith([
            { 'Email Address': 'test@example.com', expireAt: '2030-01-01', tierName: 'Premium' },
        ]);

        assert.strictEqual(
            mockApi.members.browse.mock.calls[0].arguments[0].filter,
            'email:test@example.com',
        );
    });

    test('should use --emailColumn', async () => {
        await runWith(
            [{ Subscriber: 'test@example.com', expireAt: '2030-01-01', tierName: 'Premium' }],
            { emailColumn: 'subscriber' },
        );

        assert.strictEqual(
            mockApi.members.browse.mock.calls[0].arguments[0].filter,
            'email:test@example.com',
        );
    });

    test('should fail when there is no email column', async () => {
        await assert.rejects(
            runWith([{ name: 'Test', expireAt: '2030-01-01', tierName: 'Premium' }]),
            /no email column/,
        );
        await assert.rejects(
            runWith([{ email: 'test@example.com' }], { emailColumn: 'Subscriber' }),
            /no "Subscriber" column/,
        );
    });

    test('parseDateFromText', () => {
        const { parseDateFromText } = addMemberCompFromCsv;
        assert.strictEqual(
            parseDateFromText('Substack expiry date: 2126-07-02T13:40:14.279Z'),
            '2126-07-02T13:40:14.279Z',
        );
        assert.strictEqual(parseDateFromText('Expires 2027-03-20'), '2027-03-20T00:00:00.000Z');
        assert.strictEqual(parseDateFromText('Expires 2027-13-45'), null);
        assert.strictEqual(parseDateFromText('No date here'), null);
        assert.strictEqual(parseDateFromText(''), null);
    });

    test('should make no API calls on a dry run', async () => {
        const context = {};
        mockParseCSV.mock.mockImplementation(() =>
            Promise.resolve([
                {
                    email: 'test@example.com',
                    note: 'Substack expiry date: 2027-12-02T15:31:31.000Z',
                },
                { email: 'forever@example.com', tierName: 'Basic' },
                { email: 'bad@example.com', note: 'VIP reader' },
            ]),
        );

        await addMemberCompFromCsv
            .getTaskRunner({
                ...silentRenderer,
                apiURL: 'http://localhost:2368',
                adminAPIKey: 'test-key',
                csvPath: 'test.csv',
                tierName: 'Premium',
                dryRun: true,
            })
            .run(context);

        assert.strictEqual(mockApi.members.browse.mock.callCount(), 0);
        assert.strictEqual(mockApi.members.edit.mock.callCount(), 0);
        assert.strictEqual(mockGetTiers.mock.callCount(), 0);
        assert.deepStrictEqual(context.dryRunRows, [
            { email: 'test@example.com', tier: 'Premium', expireAt: '2027-12-02T15:31:31.000Z' },
            { email: 'forever@example.com', tier: 'Basic', expireAt: '(no expiry)' },
            {
                email: 'bad@example.com',
                tier: 'Premium',
                expireAt: 'Error: No expiry date found in note: VIP reader',
            },
        ]);

        const table = addMemberCompFromCsv.getDryRunTable(context.dryRunRows);
        assert.match(table, /test@example\.com/);
        assert.match(table, /2027-12-02T15:31:31\.000Z/);
    });

    test('should show the default tier on a dry run when none is set', () => {
        assert.deepStrictEqual(
            addMemberCompFromCsv.getDryRunRows(
                [{ email: 'test@example.com', expireAt: '2030-01-01' }],
                'email',
            ),
            [{ email: 'test@example.com', tier: '(default tier)', expireAt: '2030-01-01' }],
        );
    });
});
