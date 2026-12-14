import { ui } from '@tryghost/pretty-cli';
import addMemberCompFromCSV from '../tasks/add-member-comp-from-csv.js';

const id = 'add-member-comp-from-csv';
const group = 'Members:';
const flags = 'add-member-comp-from-csv <apiURL> <adminAPIKey> <csvPath>';
const desc = 'Add member complimentary subscriptions from a CSV file';
const paramsDesc = [
    'URL to your Ghost API',
    'Admin API key',
    'Path to CSV file with an email column, plus expireAt (or a date in note) and optionally tierName',
];

const setup = (sywac) => {
    sywac.boolean('-V --verbose', {
        defaultValue: false,
        desc: 'Show verbose output',
    });
    sywac.string('--emailColumn', {
        defaultValue: null,
        desc: 'Name of the CSV column containing the email address (auto-detected if not set)',
    });
    sywac.string('--tierName', {
        defaultValue: null,
        desc: 'Tier name to use for rows with no tierName column value (defaults to the default tier)',
    });
    sywac.boolean('--dry-run', {
        defaultValue: false,
        desc: 'Show a table of who would get what, without making any changes',
    });
    sywac.number('--delayBetweenCalls', {
        defaultValue: 100,
        desc: 'The delay between API calls, in ms',
    });
};

const run = async (argv) => {
    let timer = Date.now();
    let context = { errors: [] };

    try {
        let runner = addMemberCompFromCSV.getTaskRunner(argv);
        await runner.run(context);
    } catch (error) {
        ui.log.error('Done with errors', context.errors);
    }

    if (addMemberCompFromCSV.isDryRun(argv)) {
        if (context.dryRunRows) {
            const problems = context.dryRunRows.filter((row) =>
                [row.email, row.expireAt].some((value) => value.startsWith('Error:')),
            );

            ui.log(addMemberCompFromCSV.getDryRunTable(context.dryRunRows));
            if (problems.length) {
                ui.log.warn(`${problems.length} rows have errors and would fail.`);
            }
            ui.log.ok(`Dry run: ${context.dryRunRows.length} rows previewed, no changes made.`);
        }
        return;
    }

    ui.log.ok(
        `Successfully processed CSV and updated complimentary subscriptions in ${Date.now() - timer}ms.`,
    );
};

export default {
    id,
    group,
    flags,
    desc,
    paramsDesc,
    setup,
    run,
};
