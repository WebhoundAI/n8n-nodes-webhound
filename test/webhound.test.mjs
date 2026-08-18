import assert from 'node:assert/strict';
import test from 'node:test';

import { Webhound } from '../dist/nodes/Webhound/Webhound.node.js';
import {
	WEBHOUND_MCP_ENDPOINT,
	WEBHOUND_OPERATIONS,
} from '../dist/nodes/Webhound/webhound.constants.js';
import {
	prepareWebhoundCall,
	WebhoundInputError,
} from '../dist/nodes/Webhound/webhoundParameters.js';
import {
	callWebhoundTool,
	extractToolResult,
	parseMcpEnvelope,
	parseSseEnvelope,
	redactSecret,
} from '../dist/nodes/Webhound/webhoundTransport.js';
import { WebhoundApi } from '../dist/credentials/WebhoundApi.credentials.js';

const TEST_NODE = {
	name: 'Webhound',
	type: 'webhound',
	typeVersion: 1,
	position: [0, 0],
};

function sseToolResponse(id, structuredContent, summary = 'Completed.') {
	const envelope = {
		jsonrpc: '2.0',
		id,
		result: {
			content: [{ type: 'text', text: summary }],
			structuredContent,
			isError: false,
		},
	};
	return {
		body: `event: message\ndata: ${JSON.stringify(envelope)}\n\n`,
		headers: { 'content-type': 'text/event-stream; charset=utf-8' },
		statusCode: 200,
	};
}

function createExecutionContext({
	operation = 'account',
	parameters = {},
	response,
	secret = 'wh_test_user',
	continueOnFail = false,
	inputItems = [{ json: { input: true } }],
	parameterResolver,
}) {
	let requestCount = 0;
	let seenRequest;
	const values = { operation, ...parameters };
	const context = {
		getInputData: () => inputItems,
		getCredentials: async () => ({ webhoundKey: secret }),
		getNodeParameter: (name, itemIndex, fallback) =>
			parameterResolver
				? parameterResolver({ name, itemIndex, fallback, values })
				: Object.prototype.hasOwnProperty.call(values, name)
					? values[name]
					: fallback,
		getNode: () => ({ name: 'Webhound', type: 'webhound', typeVersion: 1, position: [0, 0] }),
		continueOnFail: () => continueOnFail,
		helpers: {
			httpRequest: async (options) => {
				requestCount += 1;
				seenRequest = options;
				if (response instanceof Error) throw response;
				return typeof response === 'function' ? response(options) : response;
			},
		},
	};
	return {
		context,
		get requestCount() {
			return requestCount;
		},
		get seenRequest() {
			return seenRequest;
		},
	};
}

test('package exposes exactly the requested native actions', () => {
	assert.deepEqual(WEBHOUND_OPERATIONS, [
		'startReport',
		'startDataset',
		'watchWait',
		'getOutput',
		'getEvidencePack',
		'account',
		'help',
	]);
	const node = new Webhound();
	assert.equal(node.description.name, 'webhound');
	assert.equal(node.description.credentials[0].name, 'webhoundApi');
	const operations = node.description.properties.find(({ name }) => name === 'operation');
	assert.deepEqual(
		operations.options.map(({ value }) => value),
		WEBHOUND_OPERATIONS,
	);
	const budget = node.description.properties.find(({ name }) => name === 'budget');
	assert.equal(budget.default, 0);
	assert.equal(budget.noDataExpression, true);
});

test('credentials contain one user key and a fixed MCP endpoint', () => {
	const credential = new WebhoundApi();
	assert.equal(credential.properties.length, 1);
	assert.equal(credential.properties[0].displayName, 'WEBHOUND_KEY');
	assert.equal(credential.properties[0].typeOptions.password, true);
	assert.equal(credential.test.request.url, WEBHOUND_MCP_ENDPOINT);
	assert.equal(credential.test.request.disableFollowRedirect, true);
	assert.equal(credential.test.request.sendCredentialsOnCrossOriginRedirect, false);
	assert.equal(credential.authenticate, undefined);
	assert.equal(
		credential.test.request.headers.Authorization.includes('webhoundKey'),
		true,
	);
});

test('start report requires explicit spend confirmation before any request', async () => {
	const execution = createExecutionContext({
		operation: 'startReport',
		parameters: {
			prompt: 'Compare two markets using primary sources.',
			budget: 5,
			confirm_spend: false,
			title: '',
			outputInstructions: '',
			enableCheckpoints: false,
			useFreeRunWhenAvailable: true,
		},
		response: new Error('The network must not be called.'),
	});

	await assert.rejects(
		Webhound.prototype.execute.call(execution.context),
		/confirm_spend=true/,
	);
	assert.equal(execution.requestCount, 0);
});

test('start report requires an explicitly entered dollar budget before any request', async () => {
	const execution = createExecutionContext({
		operation: 'startReport',
		parameters: {
			prompt: 'Compare two markets using primary sources.',
			budget: 0,
			confirm_spend: true,
			title: '',
			outputInstructions: '',
			enableCheckpoints: false,
			useFreeRunWhenAvailable: true,
		},
		response: new Error('The network must not be called.'),
	});

	await assert.rejects(Webhound.prototype.execute.call(execution.context), /between \$1 and \$500/);
	assert.equal(execution.requestCount, 0);
});

test('one spend confirmation cannot multiply across input items', async () => {
	const execution = createExecutionContext({
		operation: 'startReport',
		inputItems: [{ json: { first: true } }, { json: { second: true } }],
		parameters: {
			prompt: 'Compare two markets using primary sources.',
			budget: 5,
			confirm_spend: true,
			title: '',
			outputInstructions: '',
			enableCheckpoints: false,
			useFreeRunWhenAvailable: true,
		},
		response: new Error('The network must not be called.'),
	});

	await assert.rejects(
		Webhound.prototype.execute.call(execution.context),
		/require exactly one input item/,
	);
	assert.equal(execution.requestCount, 0);
});

test('start report sends budget once and removes local confirmation', async () => {
	const execution = createExecutionContext({
		operation: 'startReport',
		parameters: {
			prompt: 'Compare two markets using primary sources.',
			budget: 5,
			confirm_spend: true,
			title: 'Market comparison',
			outputInstructions: '',
			enableCheckpoints: false,
			useFreeRunWhenAvailable: true,
		},
		response: (options) =>
			sseToolResponse(options.body.id, {
				session_id: 'report-123',
				url: 'https://www.webhound.ai/session/report-123',
			}),
	});

	const [items] = await Webhound.prototype.execute.call(execution.context);
	assert.equal(execution.requestCount, 1);
	assert.equal(execution.seenRequest.url, WEBHOUND_MCP_ENDPOINT);
	assert.equal(execution.seenRequest.disableFollowRedirect, true);
	assert.equal(execution.seenRequest.headers.Authorization, 'Bearer wh_test_user');
	assert.equal(
		execution.seenRequest.body.params.name,
		'webhound_start_report',
	);
	assert.deepEqual(execution.seenRequest.body.params.arguments, {
		prompt: 'Compare two markets using primary sources.',
		budget: 5,
		enable_checkpoints: false,
		use_free_run_when_available: true,
		title: 'Market comparison',
	});
	assert.equal('confirm_spend' in execution.seenRequest.body.params.arguments, false);
	assert.equal('model' in execution.seenRequest.body.params.arguments, false);
	assert.equal('mode' in execution.seenRequest.body.params.arguments, false);
	assert.equal('default_model' in execution.seenRequest.body.params.arguments, false);
	assert.equal(items[0].json.session_id, 'report-123');
	assert.equal(items[0].json.mcp_summary, 'Completed.');
});

test('failed spend start makes one request and returns a safe error', async () => {
	const secret = 'wh_test_never_log';
	const execution = createExecutionContext({
		operation: 'startDataset',
		secret,
		parameters: {
			prompt: 'Build a sourced list of ten companies.',
			budget: 5,
			confirm_spend: true,
			title: '',
			schemaJson: '',
			enableCheckpoints: false,
			useFreeRunWhenAvailable: true,
		},
		response: new Error(`upstream echoed ${secret}`),
	});

	await assert.rejects(
		Webhound.prototype.execute.call(execution.context),
		/The request was not retried/,
	);
	assert.equal(execution.requestCount, 1);
});

test('dataset schema is parsed and mapped without retired fields', () => {
	const prepared = prepareWebhoundCall(
		'startDataset',
		{
			prompt: 'Build a sourced list of ten companies.',
			budget: 7.5,
			confirm_spend: true,
			schemaJson: '{"company":{"type":"string"}}',
			enableCheckpoints: true,
			useFreeRunWhenAvailable: false,
		},
		TEST_NODE,
	);
	assert.equal(prepared.toolName, 'webhound_start_dataset');
	assert.deepEqual(prepared.arguments.schema, { company: { type: 'string' } });
	assert.equal(prepared.arguments.budget, 7.5);
	for (const retired of ['model', 'mode', 'default_model', 'confirm_spend']) {
		assert.equal(retired in prepared.arguments, false);
	}
});

test('invalid dataset schema is rejected locally', () => {
	assert.throws(
		() =>
			prepareWebhoundCall(
				'startDataset',
				{
					prompt: 'Build a sourced list of ten companies.',
					budget: 5,
					confirm_spend: true,
					schemaJson: '{not-json}',
				},
				TEST_NODE,
			),
		(error) =>
			error instanceof WebhoundInputError && /valid JSON/.test(error.message),
	);
});

test('watch maps zero to watch and a bounded wait to wait', () => {
	assert.deepEqual(
		prepareWebhoundCall(
			'watchWait',
			{
				sessionId: 'session-123',
				waitSeconds: 0,
				pollIntervalSeconds: 10,
			},
			TEST_NODE,
		),
		{
			toolName: 'webhound_watch',
			arguments: { session_id: 'session-123' },
			spendBearing: false,
		},
	);
	assert.deepEqual(
		prepareWebhoundCall(
			'watchWait',
			{
				sessionId: 'session-123',
				waitSeconds: 60,
				pollIntervalSeconds: 10,
			},
			TEST_NODE,
		),
		{
			toolName: 'webhound_wait',
			arguments: {
				session_id: 'session-123',
				max_wait_seconds: 60,
				poll_interval_seconds: 10,
			},
			spendBearing: false,
		},
	);
});

test('SSE and JSON responses preserve done as the authoritative field', () => {
	const id = 'request-1';
	const structured = {
		status: 'researching',
		done: false,
		output_ready: true,
	};
	const sse = `event: ping\ndata: {"kind":"progress"}\n\nevent: message\ndata: ${JSON.stringify({
		jsonrpc: '2.0',
		id,
		result: {
			content: [{ type: 'text', text: 'Still running.' }],
			structuredContent: structured,
		},
	})}\n\n`;
	const envelope = parseSseEnvelope(sse, TEST_NODE);
	const result = extractToolResult(
		envelope,
		id,
		'wh_test',
		'webhound_watch',
		TEST_NODE,
	);
	assert.equal(result.structuredContent.done, false);
	assert.equal(result.structuredContent.output_ready, true);
	assert.equal(result.summary, 'Still running.');
	assert.deepEqual(
		parseMcpEnvelope(JSON.stringify(envelope), '', TEST_NODE),
		envelope,
	);
});

test('response errors redact WEBHOUND_KEY', () => {
	const secret = 'wh_test_never_log';
	assert.equal(redactSecret(`bad ${secret}`, secret), 'bad [REDACTED]');
	assert.throws(
		() =>
			extractToolResult(
				{
					jsonrpc: '2.0',
					id: 'request-1',
					error: { code: -32000, message: `upstream echoed ${secret}` },
				},
				'request-1',
				secret,
				'webhound_account',
				TEST_NODE,
			),
		(error) =>
			!error.message.includes(secret) && error.message.includes('[REDACTED]'),
	);
});

test('read actions map to the expected MCP tools', () => {
	assert.equal(
		prepareWebhoundCall('account', {}, TEST_NODE).toolName,
		'webhound_account',
	);
	assert.equal(
		prepareWebhoundCall(
			'getOutput',
			{
				sessionId: 'session-123',
				kind: 'auto',
				select: 'output',
				allowPartial: false,
			},
			TEST_NODE,
		).toolName,
		'webhound_get_output',
	);
	assert.equal(
		prepareWebhoundCall(
			'getEvidencePack',
			{
				sessionId: 'session-123',
				kind: 'auto',
				includeWorkingDocs: true,
				includeClaims: true,
				includeSources: true,
				allowPartial: false,
			},
			TEST_NODE,
		).toolName,
		'webhound_get_evidence_pack',
	);
	assert.equal(
		prepareWebhoundCall(
			'help',
			{
				topic: 'budget',
				question: 'How does budget define effort?',
			},
			TEST_NODE,
		).toolName,
		'webhound_help',
	);
});

test('missing credentials and unsupported operations fail before a request', async () => {
	const missing = createExecutionContext({
		secret: '   ',
		response: new Error('network should not be called'),
	});
	await assert.rejects(Webhound.prototype.execute.call(missing.context), /WEBHOUND_KEY is missing/);
	assert.equal(missing.requestCount, 0);

	const unsupported = createExecutionContext({
		operation: 'notARealOperation',
		response: new Error('network should not be called'),
	});
	await assert.rejects(
		Webhound.prototype.execute.call(unsupported.context),
		/Unsupported operation: notARealOperation/,
	);
	assert.equal(unsupported.requestCount, 0);
});

test('continue-on-fail returns safe paired errors and keeps processing read items', async () => {
	const secret = 'wh_do_not_return';
	const unsupported = createExecutionContext({
		operation: 'notARealOperation',
		secret,
		continueOnFail: true,
		response: new Error('network should not be called'),
	});
	const [unsupportedItems] = await Webhound.prototype.execute.call(unsupported.context);
	assert.deepEqual(unsupportedItems, [
		{
			json: { error: 'Unsupported operation: notARealOperation' },
			pairedItem: { item: 0 },
		},
	]);

	const batch = createExecutionContext({
		operation: 'account',
		inputItems: [{ json: { first: true } }, { json: { second: true } }],
		response: (options) =>
			sseToolResponse(options.body.id, { request_number: Number(options.body.id.endsWith('-1')) + 1 }),
	});
	const [batchItems] = await Webhound.prototype.execute.call(batch.context);
	assert.equal(batch.requestCount, 2);
	assert.deepEqual(batchItems.map(({ pairedItem }) => pairedItem), [{ item: 0 }, { item: 1 }]);
	assert.deepEqual(batchItems.map(({ json }) => json.request_number), [1, 2]);
});

test('per-item spend guard and unknown exceptions are contained by continue-on-fail', async () => {
	const inputItems = [{ json: { first: true } }, { json: { second: true } }];
	const changingOperation = createExecutionContext({
		inputItems,
		continueOnFail: true,
		response: (options) => sseToolResponse(options.body.id, { credits: 10 }),
		parameterResolver: ({ name, itemIndex, fallback, values }) => {
			if (name === 'operation') return itemIndex === 0 ? 'account' : 'startReport';
			return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : fallback;
		},
	});
	const [guardedItems] = await Webhound.prototype.execute.call(changingOperation.context);
	assert.equal(changingOperation.requestCount, 1);
	assert.equal(guardedItems[0].json.credits, 10);
	assert.match(guardedItems[1].json.error, /require exactly one input item/);

	const unknownError = createExecutionContext({
		inputItems,
		continueOnFail: true,
		response: (options) => sseToolResponse(options.body.id, { credits: 10 }),
		parameterResolver: ({ name, itemIndex, fallback, values }) => {
			if (name === 'operation' && itemIndex === 1) throw new Error('must not escape');
			return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : fallback;
		},
	});
	const [safeItems] = await Webhound.prototype.execute.call(unknownError.context);
	assert.equal(safeItems[1].json.error, 'Webhound action failed.');
});

test('start inputs validate prompts, finite budgets, optional fields, and schema objects', () => {
	for (const budget of ['5', Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.throws(
			() => prepareWebhoundCall('startReport', {
				prompt: 'A valid research prompt',
				budget,
				confirm_spend: true,
			}, TEST_NODE),
			/dollar amount from 1 to 500/,
		);
	}
	for (const budget of [-1, 0, 500.01]) {
		assert.throws(
			() => prepareWebhoundCall('startReport', {
				prompt: 'A valid research prompt',
				budget,
				confirm_spend: true,
			}, TEST_NODE),
			/between \$1 and \$500/,
		);
	}
	assert.throws(
		() => prepareWebhoundCall('startReport', {
			prompt: 'short',
			budget: 5,
			confirm_spend: true,
		}, TEST_NODE),
		/at least 8 characters/,
	);

	const report = prepareWebhoundCall('startReport', {
		prompt: '  A properly scoped research prompt.  ',
		budget: 500,
		confirm_spend: true,
		title: '  Evidence review  ',
		outputInstructions: '  Use a table.  ',
	}, TEST_NODE);
	assert.deepEqual(report.arguments, {
		prompt: 'A properly scoped research prompt.',
		budget: 500,
		enable_checkpoints: false,
		use_free_run_when_available: true,
		title: 'Evidence review',
		output_instructions: 'Use a table.',
	});

	for (const schemaJson of ['null', '[]', '"string"']) {
		assert.throws(
			() => prepareWebhoundCall('startDataset', {
				prompt: 'A properly scoped dataset prompt.',
				budget: 5,
				confirm_spend: true,
				schemaJson,
			}, TEST_NODE),
			/JSON object/,
		);
	}
});

test('watch and read parameters enforce bounds and apply documented defaults', () => {
	for (const waitSeconds of [undefined, '0', 1.5, -1, 111]) {
		assert.throws(
			() => prepareWebhoundCall('watchWait', {
				sessionId: 'session-123',
				waitSeconds,
				pollIntervalSeconds: 10,
			}, TEST_NODE),
			/waitSeconds must be a whole number/,
		);
	}
	for (const pollIntervalSeconds of [undefined, 2, 3.5, 31]) {
		assert.throws(
			() => prepareWebhoundCall('watchWait', {
				sessionId: 'session-123',
				waitSeconds: 1,
				pollIntervalSeconds,
			}, TEST_NODE),
			/pollIntervalSeconds must be a whole number/,
		);
	}
	assert.throws(
		() => prepareWebhoundCall('getOutput', { sessionId: '   ' }, TEST_NODE),
		/sessionId is required/,
	);

	assert.deepEqual(
		prepareWebhoundCall('getOutput', {
			sessionId: ' session-123 ',
			documentName: ' Final ',
		}, TEST_NODE).arguments,
		{
			session_id: 'session-123',
			kind: 'auto',
			select: 'output',
			allow_partial: false,
			doc_name: 'Final',
		},
	);
	assert.deepEqual(
		prepareWebhoundCall('getEvidencePack', { sessionId: 'session-123' }, TEST_NODE).arguments,
		{
			session_id: 'session-123',
			kind: 'auto',
			include_working_docs: true,
			include_claims: true,
			include_sources: true,
			allow_partial: false,
		},
	);
	assert.deepEqual(prepareWebhoundCall('help', {}, TEST_NODE).arguments, { topic: 'overview' });
});

test('SSE parsing ignores progress noise, supports multiline data, and selects the final envelope', () => {
	const body = [
		'data:',
		'',
		'data: [DONE]',
		'',
		'data: not-json',
		'',
		'data: null',
		'',
		'data: {"jsonrpc":"2.0","id":"progress"}',
		'',
		'data: {"jsonrpc":"2.0",',
		'data: "id":"final","result":{"structuredContent":{"done":true}}}',
		'',
	].join('\n');
	assert.equal(parseSseEnvelope(body, TEST_NODE).id, 'final');
	assert.throws(() => parseSseEnvelope('event: ping\ndata: [DONE]\n\n', TEST_NODE), /no complete/);

	const errorEnvelope = parseSseEnvelope(
		'data: {"id":"first","result":{}}\n\ndata: {"id":"last","error":{"code":1}}\n\n',
		TEST_NODE,
	);
	assert.equal(errorEnvelope.id, 'last');
});

test('MCP parsing accepts records and SSE while rejecting malformed envelopes', () => {
	const envelope = { jsonrpc: '2.0', id: 'request-1', result: {} };
	assert.equal(parseMcpEnvelope(envelope, '', TEST_NODE), envelope);
	assert.deepEqual(
		parseMcpEnvelope(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`, 'TEXT/EVENT-STREAM', TEST_NODE),
		envelope,
	);
	assert.deepEqual(
		parseMcpEnvelope(`prefix\ndata: ${JSON.stringify(envelope)}\n\n`, '', TEST_NODE),
		envelope,
	);
	assert.throws(() => parseMcpEnvelope('{bad-json}', '', TEST_NODE), /invalid JSON/);
	assert.throws(() => parseMcpEnvelope('[]', '', TEST_NODE), /invalid JSON-RPC envelope/);
});

test('tool result extraction checks IDs, errors, fallbacks, summaries, and redaction', () => {
	assert.throws(
		() => extractToolResult({ id: 'wrong', result: {} }, 'right', 'secret', 'tool', TEST_NODE),
		/mismatched response/,
	);
	assert.throws(
		() => extractToolResult({}, 'request', 'secret', 'tool', TEST_NODE),
		/no tool result/,
	);
	assert.throws(
		() => extractToolResult({ error: {} }, 'request', 'secret', 'tool', TEST_NODE),
		/MCP error \(unknown\): Unknown MCP error/,
	);
	assert.throws(
		() => extractToolResult({ result: { isError: true, content: [] } }, 'request', 'secret', 'tool', TEST_NODE),
		/Webhound rejected the tool call/,
	);
	assert.throws(
		() => extractToolResult({
			result: { isError: true, content: [{ type: 'text', text: 'bad secret' }] },
		}, 'request', 'secret', 'tool', TEST_NODE),
		(error) => !error.message.includes('secret') && error.message.includes('[REDACTED]'),
	);

	const content = [
		null,
		{ type: 'image', text: 'ignored' },
		{ type: 'text', text: '' },
		{ type: 'text', text: 'Line one' },
		{ type: 'text', text: 'Line two' },
	];
	const fallback = extractToolResult({ id: null, result: { content } }, 'request', '', 'tool_name', TEST_NODE);
	assert.equal(fallback.summary, 'Line one\nLine two');
	assert.deepEqual(fallback.structuredContent, { content });
	assert.deepEqual(
		extractToolResult({ result: { structuredContent: {} } }, 'request', '', 'tool_name', TEST_NODE),
		{ summary: 'tool_name completed.', structuredContent: {} },
	);
	assert.equal(redactSecret('unchanged', ''), 'unchanged');
	assert.equal(redactSecret('secret/secret', 'secret'), '[REDACTED]/[REDACTED]');
});

test('transport maps every HTTP failure class without retrying', async () => {
	const cases = [
		[301, /unexpected redirect/],
		[401, /rejected WEBHOUND_KEY/],
		[403, /rejected WEBHOUND_KEY/],
		[429, /rate-limiting/],
		[500, /temporarily unavailable \(HTTP 500\)/],
		[418, /rejected the request \(HTTP 418\)/],
		[202, /unexpected HTTP 202/],
	];
	for (const [statusCode, pattern] of cases) {
		const execution = createExecutionContext({ response: { body: '{}', statusCode } });
		await assert.rejects(
			callWebhoundTool.call(execution.context, 'webhound_account', {}, 0, 'wh_test'),
			pattern,
		);
		assert.equal(execution.requestCount, 1);
	}
});

test('transport accepts 200 defaults and 201 JSON while pinning safe request options', async () => {
	const defaultStatus = createExecutionContext({
		response: (options) => ({
			body: {
				id: options.body.id,
				result: { structuredContent: { credits: 12 } },
			},
			statusCode: Number.NaN,
		}),
	});
	const first = await callWebhoundTool.call(
		defaultStatus.context,
		'webhound_account',
		{},
		0,
		'wh_test',
	);
	assert.equal(first.structuredContent.credits, 12);
	assert.equal(defaultStatus.seenRequest.method, 'POST');
	assert.equal(defaultStatus.seenRequest.ignoreHttpStatusErrors, true);
	assert.equal(defaultStatus.seenRequest.returnFullResponse, true);
	assert.equal(defaultStatus.seenRequest.json, false);
	assert.equal(defaultStatus.seenRequest.headers.Authorization, 'Bearer wh_test');
	assert.match(defaultStatus.seenRequest.headers['User-Agent'], /^n8n-nodes-webhound\//);

	const created = createExecutionContext({
		response: (options) => ({
			body: JSON.stringify({
				id: options.body.id,
				result: { content: [{ type: 'text', text: 'Created.' }], structuredContent: { ok: true } },
			}),
			headers: { 'Content-Type': 'application/json' },
			statusCode: 201,
		}),
	});
	assert.equal(
		(await callWebhoundTool.call(created.context, 'webhound_account', {}, 0, 'wh_test')).summary,
		'Created.',
	);
});
