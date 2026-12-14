import Promise from 'bluebird';
import _ from 'lodash';
import GhostAdminAPI from '@tryghost/admin-api';
import { makeTaskRunner } from '@tryghost/listr-smart-renderer';
import fsUtils from '@tryghost/mg-fs-utils';
import { ui } from '@tryghost/pretty-cli';
import { getTiers } from '../lib/admin-api-call.js';
import errors from '@tryghost/errors';
import Table from 'tty-table';

const EMAIL_COLUMN_ALIASES = ['email', 'emailaddress', 'memberemail', 'subscriberemail'];
const DATE_IN_TEXT =
    /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/;

const normaliseColumnName = (name) => name.toLowerCase().replace(/[^a-z]/g, '');

/**
 * Work out which CSV column holds the email address.
 * Uses `emailColumn` if given, otherwise looks for a common email column name.
 */
const findEmailColumn = (row, emailColumn = null) => {
    const columns = Object.keys(row || {});

    if (emailColumn) {
        return (
            columns.find((column) => column === emailColumn) ||
            columns.find((column) => column.toLowerCase() === emailColumn.toLowerCase()) ||
            null
        );
    }

    for (const alias of EMAIL_COLUMN_ALIASES) {
        const found = columns.find((column) => normaliseColumnName(column) === alias);
        if (found) {
            return found;
        }
    }

    return null;
};

/**
 * Pull a date out of free text, e.g. `Substack expiry date: 2027-12-02T15:31:31.000Z`
 * Returns an ISO string, or null if there is no valid date.
 */
const parseDateFromText = (text) => {
    const match = String(text || '').match(DATE_IN_TEXT);
    if (!match) {
        return null;
    }

    const date = new Date(match[0].replace(' ', 'T'));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/**
 * Get the expiry for a row: the `expireAt` column wins, otherwise a date found in `note`.
 * Throws if `note` has a value but no date, so we never silently add a non-expiring comp.
 */
const getExpiry = (row) => {
    if (row.expireAt) {
        return row.expireAt;
    }

    if (row.note) {
        const expiry = parseDateFromText(row.note);
        if (!expiry) {
            throw new Error(`No expiry date found in note: ${row.note}`);
        }
        return expiry;
    }

    return undefined;
};

/**
 * The tier to use when a row doesn't name one: the only active paid tier,
 * or Ghost's original `default-product` tier if there are several.
 * Returns undefined if it can't be decided.
 */
const getDefaultTier = (tiers) => {
    const paidTiers = tiers.filter((tier) => tier.type === 'paid' && tier.active !== false);

    if (paidTiers.length === 1) {
        return paidTiers[0];
    }

    return paidTiers.find((tier) => tier.slug === 'default-product');
};

const isDryRun = (options) => Boolean(options.dryRun || options['dry-run']);

/**
 * Work out what each CSV row would be given, without calling the API.
 * Problems that would fail the row in a real run are shown in place of the value.
 */
const getDryRunRows = (csvRows, emailColumn, tierName = null) => {
    return csvRows.map((row) => {
        let expireAt;
        try {
            expireAt = getExpiry(row) || '(no expiry)';
        } catch (error) {
            expireAt = `Error: ${error.message}`;
        }

        return {
            email: (row[emailColumn] || '').trim() || 'Error: No email address',
            tier: row.tierName || tierName || '(default tier)',
            expireAt,
        };
    });
};

const getDryRunTable = (rows) => {
    const header = [
        { value: 'email', alias: 'Email', align: 'left', headerAlign: 'left' },
        { value: 'tier', alias: 'Tier', align: 'left', headerAlign: 'left' },
        { value: 'expireAt', alias: 'Expires', align: 'left', headerAlign: 'left' },
    ];

    return Table(header, rows, { compact: true }).render();
};

const initialise = (options) => {
    return {
        title: 'Initialising API connection and reading CSV',
        task: async (ctx, task) => {
            let defaults = {
                verbose: false,
                delayBetweenCalls: 100,
            };

            const url = options.apiURL.replace(/\/$/, '');
            const key = options.adminAPIKey;
            const api = new GhostAdminAPI({
                url: url.replace('localhost', '127.0.0.1'),
                key,
                version: 'v5.0',
            });

            ctx.args = _.mergeWith(defaults, options);
            ctx.api = api;
            ctx.updated = [];
            ctx.errors = [];
            ctx.membersFound = 0;
            ctx.tiersFound = 0;

            // Parse the CSV
            ctx.csvRows = await fsUtils.csv.parseCSV(options.csvPath);
            ctx.emailColumn = findEmailColumn(ctx.csvRows[0], options.emailColumn);
            if (ctx.csvRows.length && !ctx.emailColumn) {
                throw new errors.ValidationError({
                    message: options.emailColumn
                        ? `CSV has no "${options.emailColumn}" column`
                        : 'CSV has no email column - use --emailColumn to specify it',
                });
            }

            task.output = `Initialised API and loaded ${ctx.csvRows.length} CSV rows`;
        },
    };
};

const getFullTaskList = (options) => {
    if (isDryRun(options)) {
        return [
            initialise(options),
            {
                title: 'Building dry run preview',
                task: (ctx, task) => {
                    ctx.dryRunRows = getDryRunRows(ctx.csvRows, ctx.emailColumn, ctx.args.tierName);
                    task.output = `Previewed ${ctx.dryRunRows.length} rows, no changes made`;
                },
            },
        ];
    }

    return [
        initialise(options),
        {
            title: 'Processing CSV rows',
            task: async (ctx, task) => {
                let hasErrors = false;
                ctx.successfulRows = 0;
                await Promise.mapSeries(ctx.csvRows, async (row, idx) => {
                    const email = (row[ctx.emailColumn] || '').trim();
                    const tierName = row.tierName || ctx.args.tierName;
                    try {
                        if (!email) {
                            throw new Error('No email address');
                        }
                        const expireAt = getExpiry(row);

                        // Find member by email
                        const members = await ctx.api.members.browse({ filter: `email:${email}` });
                        if (!members.length) {
                            hasErrors = true;
                            ctx.errors.push(`Row ${idx + 1}: No member found for email: ${email}`);
                            return;
                        }
                        ctx.membersFound = ctx.membersFound + 1;
                        const member = members[0];

                        // Find tier by name using direct API call
                        ctx.tiers =
                            ctx.tiers ||
                            (await getTiers({
                                apiURL: options.apiURL,
                                adminAPIKey: options.adminAPIKey,
                            }));
                        const tier = tierName
                            ? ctx.tiers.find((t) => t.name === tierName)
                            : getDefaultTier(ctx.tiers);
                        if (!tier) {
                            hasErrors = true;
                            ctx.errors.push(
                                tierName
                                    ? `Row ${idx + 1}: No tier found for name: ${tierName}`
                                    : `Row ${idx + 1}: No tier set and the default tier is ambiguous - add a tierName column or use --tierName`,
                            );
                            return;
                        }
                        ctx.tiersFound = ctx.tiersFound + 1;

                        // Add new complimentary subscription
                        const updated = await ctx.api.members.edit({
                            id: member.id,
                            tiers: [{ id: tier.id, expiry_at: expireAt }],
                        });
                        ctx.updated.push(updated);
                        ctx.successfulRows = ctx.successfulRows + 1;
                        await Promise.delay(ctx.args.delayBetweenCalls);
                    } catch (error) {
                        hasErrors = true;
                        ctx.errors.push(
                            `Row ${idx + 1}: ${error.context || error.message} (email: ${email})`,
                        );
                    }
                });

                if (hasErrors) {
                    task.output = `Processed ${ctx.csvRows.length} rows.`;
                    // Print summary
                    ui.log.ok(`\nSummary:`);
                    ui.log.ok(`  Total rows processed: ${ctx.csvRows.length}`);
                    ui.log.ok(`  Successful rows: ${ctx.successfulRows}`);
                    ui.log.ok(`  Failed rows: ${ctx.errors.length}`);
                    ui.log.ok(`  Members found: ${ctx.membersFound}`);
                    ui.log.ok(`  Tiers found: ${ctx.tiersFound}`);
                    ui.log.ok(`  Subscriptions updated: ${ctx.updated.length}`);
                    ui.log.warn(`  Errors: ${ctx.errors.length}`);

                    throw new errors.InternalServerError({
                        message: 'Failed to process some rows',
                        context: `Processed ${ctx.csvRows.length} rows with ${ctx.errors.length} errors`,
                    });
                }

                task.output = `Processed ${ctx.csvRows.length} rows.`;
                // Print summary
                ui.log.ok(`\nSummary:`);
                ui.log.ok(`  Total rows processed: ${ctx.csvRows.length}`);
                ui.log.ok(`  Successful rows: ${ctx.successfulRows}`);
                ui.log.ok(`  Members found: ${ctx.membersFound}`);
                ui.log.ok(`  Tiers found: ${ctx.tiersFound}`);
                ui.log.ok(`  Subscriptions updated: ${ctx.updated.length}`);
                ui.log.ok('  No errors encountered.');
            },
        },
    ];
};

const getTaskRunner = (options) => {
    let tasks = getFullTaskList(options);
    return makeTaskRunner(tasks, Object.assign({ topLevel: true }, options));
};

export default {
    findEmailColumn,
    parseDateFromText,
    getExpiry,
    getDefaultTier,
    isDryRun,
    getDryRunRows,
    getDryRunTable,
    initialise,
    getFullTaskList,
    getTaskRunner,
};
