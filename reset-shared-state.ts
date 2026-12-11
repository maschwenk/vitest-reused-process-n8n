// Listed first in setupFiles, so it runs before every test file. With the
// reused-process pool, one worker process runs many test files. Vitest resets
// the test's own modules between files, but packages that stay loaded in the
// process (nock, luxon, moment-timezone, @n8n/di) keep their state. Record how
// the first file found them and put them back before each later file, so every
// file starts the way it would in a fresh process.
import { createRequire } from 'node:module';
import { Container } from '@n8n/di';
import { Settings as LuxonSettings } from 'luxon';
// snowflake-sdk bundles moment-timezone 0.5.48 (tzdata 2025b), whose guard
// against double-loading is commented out. When a Snowflake test loads it later
// in the worker, it overwrites moment.tz and moment.fn.tz on the shared moment
// instance with older timezone data. Snapshot nodes-base's 0.6.5 copy here and
// restore it before each later file.
import moment from 'moment-timezone';
import nock from 'nock';
import { vi } from 'vitest';

const require = createRequire(import.meta.url);

// n8n-workflow is loaded both as ESM (from tests) and as CommonJS (from n8n-core's
// built code), and each build imports a different copy of luxon. Reset both.
const luxonCopies = [
	...new Set([LuxonSettings, (require('luxon') as typeof import('luxon')).Settings]),
];
const LUXON_KEYS = [
	'defaultZone',
	'defaultLocale',
	'defaultNumberingSystem',
	'defaultOutputCalendar',
	'defaultWeekSettings',
	'twoDigitCutoffYear',
	'throwOnInvalid',
	'now',
] as const;
const TIMER_KEYS = [
	'setTimeout',
	'clearTimeout',
	'setInterval',
	'clearInterval',
	'setImmediate',
	'clearImmediate',
	'queueMicrotask',
	'Date',
] as const;
const MOMENT_KEYS = ['tz', 'defaultZone', 'updateOffset', '_getDefaultDateParts'] as const;
const MOMENT_FN_KEYS = ['tz', 'zoneName', 'zoneAbbr', 'utc', 'local', 'utcOffset'] as const;

type Listener = (...args: unknown[]) => void;
interface Baseline {
	nockActive: boolean;
	netConnectEnabled: boolean;
	nockListeners: Array<[string | symbol, Listener]>;
	luxon: Array<Record<string, unknown>>;
	timers: Record<string, unknown>;
	momentProps: Record<string, unknown>;
	momentFnProps: Record<string, unknown>;
	momentPropertiesLength: number | null;
	momentTzDataVersion: string;
	momentTzData: unknown;
	processExitListeners: Set<Listener>;
}

const KEY = Symbol.for('n8n.vitest.sharedStateBaseline');
const state = globalThis as unknown as Record<symbol, Baseline | undefined>;
const globals = globalThis as unknown as Record<string, unknown>;
const momentObj = moment as unknown as Record<string, unknown>;
const momentFn = moment.fn as unknown as Record<string, unknown>;
const baseline = state[KEY];

if (!baseline) {
	const mode = nock.back.currentMode;
	const nockListeners: Baseline['nockListeners'] = [];
	for (const event of nock.emitter.eventNames()) {
		for (const fn of nock.emitter.rawListeners(event)) nockListeners.push([event, fn as Listener]);
	}
	const momentPropsArr = momentObj.momentProperties;
	state[KEY] = {
		nockActive: nock.isActive(),
		netConnectEnabled: mode === 'dryrun' || mode === 'wild',
		nockListeners,
		luxon: luxonCopies.map((settings) =>
			Object.fromEntries(LUXON_KEYS.map((k) => [k, (settings as Record<string, unknown>)[k]])),
		),
		timers: Object.fromEntries(TIMER_KEYS.map((k) => [k, globals[k]])),
		momentProps: Object.fromEntries(MOMENT_KEYS.map((k) => [k, momentObj[k]])),
		momentFnProps: Object.fromEntries(MOMENT_FN_KEYS.map((k) => [k, momentFn[k]])),
		momentPropertiesLength: Array.isArray(momentPropsArr) ? momentPropsArr.length : null,
		momentTzDataVersion: moment.tz.dataVersion,
		momentTzData: require('moment-timezone/data/packed/latest.json'),
		processExitListeners: new Set(process.rawListeners('exit') as Listener[]),
	};
} else {
	// 1. nock: reinstall the interceptor if a file called nock.restore(), drop leftover mocks.
	if (baseline.nockActive && !nock.isActive()) nock.activate();
	nock.cleanAll();
	if (baseline.netConnectEnabled) nock.enableNetConnect();
	else nock.disableNetConnect();
	nock.emitter.removeAllListeners();
	for (const [event, fn] of baseline.nockListeners) nock.emitter.on(event, fn);

	// 2. Fake timers a file turned on and never turned off.
	vi.useRealTimers();
	for (const k of TIMER_KEYS) if (globals[k] !== baseline.timers[k]) globals[k] = baseline.timers[k];

	// 3. Luxon settings, e.g. the default timezone WorkflowDataProxy sets.
	luxonCopies.forEach((settings, i) => {
		const target = settings as Record<string, unknown>;
		for (const k of LUXON_KEYS) if (target[k] !== baseline.luxon[i][k]) target[k] = baseline.luxon[i][k];
	});

	// 4. moment-timezone: undo snowflake-sdk's older 0.5.48 copy overwriting moment.tz / moment.fn.
	for (const k of MOMENT_KEYS) {
		if (momentObj[k] !== baseline.momentProps[k]) momentObj[k] = baseline.momentProps[k];
	}
	for (const k of MOMENT_FN_KEYS) {
		if (momentFn[k] !== baseline.momentFnProps[k]) momentFn[k] = baseline.momentFnProps[k];
	}
	if (
		baseline.momentPropertiesLength !== null &&
		Array.isArray(momentObj.momentProperties) &&
		momentObj.momentProperties.length > baseline.momentPropertiesLength
	) {
		momentObj.momentProperties.length = baseline.momentPropertiesLength;
	}
	if (moment.tz.dataVersion !== baseline.momentTzDataVersion) {
		moment.tz.load(baseline.momentTzData as Parameters<typeof moment.tz.load>[0]);
	}

	// 5. Services and mocks earlier files put in the shared @n8n/di container,
	// plus any process exit listeners those services (e.g. SSHClientsManager) left behind.
	Container.reset();
	for (const fn of process.rawListeners('exit') as Listener[]) {
		if (!baseline.processExitListeners.has(fn)) process.off('exit', fn);
	}
}
