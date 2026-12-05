import { PresetError } from './core.mjs';
import { normalizeDirectionPacket } from './presenter.mjs';

export const TOOL_NAMES = Object.freeze(['rp_last_step_catalog', 'rp_last_step_read', 'rp_last_step_patch', 'rp_present']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = { type: 'string' };
const strings = { type: 'array', items: string };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const jsonOutput = {
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

// The selected executor owns the reserved PTC transport schema.
export function usesNativeTools(ctx, agent) {
  return !ctx.tools.selectExecutor(agent).describe([]).schemas.some((tool) => tool.name === 'run_code');
}

export function requireNativeTools(ctx, agent) {
  if (!usesNativeTools(ctx, agent)) throw new PresetError('NATIVE_TOOLS_REQUIRED', 'RP final presentation requires native tool presentation. Preset migration and preview remain available.', 409);
}

function argumentsFor(input, allowed) {
  if (!object(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new PresetError('INVALID_TOOL_ARGUMENTS', 'Unexpected RP tool arguments');
  }
}

function caller(service, exec) {
  const agent = exec.agent;
  const sessionId = agent?.session?.id;
  if (typeof sessionId !== 'string' || !sessionId || typeof agent.session.deriveMessages !== 'function') {
    throw new PresetError('AGENT_REQUIRED', 'RP tools require the calling agent session', 403);
  }
  exec.signal.throwIfAborted();
  if (!service.isEnabled(sessionId)) throw new PresetError('BINDING_NOT_FOUND', 'Bind a ready RP profile to this session first', 409);
  return { agent, sessionId, signal: exec.signal };
}

function terminalContext(exec, sessionId, sole) {
  const messages = exec.agent.session.deriveMessages();
  const message = messages.findLast((item) => item.role === 'assistant');
  const calls = message?.content?.filter((item) => item.type === 'tool-call') ?? [];
  if (exec.parent !== undefined || exec.callId !== exec.rootCallId || typeof exec.callId !== 'string'
    || typeof message?.id !== 'string' || !message.id || sole && calls.length !== 1
    || calls.at(-1)?.id !== exec.callId || calls.at(-1)?.name !== 'rp_present') {
    throw new PresetError('PRESENTATION_NOT_TERMINAL', sole ? 'Owner writer regeneration and frozen retry require rp_present as the sole direct tool call' : 'rp_present must be the last direct tool call in the assistant batch', 409);
  }
  return JSON.stringify([sessionId, message.id, exec.callId]);
}

/** Internal helper: this module is not a second Cordis/client plugin. */
export function registerRpLastStepAgent(ctx, service) {
  const disposers = [];
  const definitions = [];
  const scopes = new Map();
  let stopped = false;
  let syncing = false;
  const add = (tool) => definitions.push(tool);
  const release = (record) => {
    for (const dispose of record.tools.splice(0).reverse()) dispose();
    record.restriction?.(); record.restriction = undefined;
  };
  function sync(subject) {
    if (stopped || syncing) return;
    syncing = true;
    try {
      const agents = ctx.agents.list();
      if (subject && !agents.includes(subject)) agents.push(subject);
      for (const [agent, record] of scopes) if (!agents.includes(agent)) { release(record); scopes.delete(agent); }
      for (const agent of agents) {
        let record = scopes.get(agent);
        if (!record) { record = { tools: [], restriction: undefined }; scopes.set(agent, record); }
        if (usesNativeTools(ctx, agent)) {
          record.restriction?.(); record.restriction = undefined;
          if (!record.tools.length) {
            try { for (const tool of definitions) record.tools.push(agent.ctx.tools.register(tool, {
              when: (context) => context.agent === agent && object(context.modelSelection)
                && stepSnapshot(agent, context.modelSelection).enabled,
            })); }
            catch (error) { release(record); throw error; }
          }
        } else if (record.tools.length) {
          for (const dispose of record.tools.splice(0).reverse()) dispose();
        }
      }
      // Every native scope captures a disabled snapshot before a later bind.
      // PTC descendants still mask inherited native RP capabilities.
      for (const agent of agents) {
        const record = scopes.get(agent);
        if (usesNativeTools(ctx, agent) || record.restriction) continue;
        const inherited = TOOL_NAMES.filter((name) => ctx.tools.get(name, agent) !== undefined);
        if (inherited.length) record.restriction = agent.ctx.tools.restrict({ deny: inherited });
      }
    } finally { syncing = false; }
  }
  const snapshots = new WeakMap();
  const currentAgent = (context) => {
    const agent = ctx.agents.currentInitiator();
    return context?.agent && context.agent !== agent ? undefined : agent;
  };
  const capture = (agent) => {
    const id = agent?.session?.id;
    if (agent && (service.hasBinding?.(id) ?? service.isEnabled(id))) requireNativeTools(ctx, agent);
    return service.contextSnapshot?.(id) ?? {
      enabled: service.isEnabled(id), bindingMarker: service.bindingMarker(id), agentContext: service.agentContext(id),
    };
  };
  function stepSnapshot(agent, selection) {
    const entry = snapshots.get(selection);
    if (entry?.agent === agent) return entry.value;
    const value = capture(agent);
    snapshots.set(selection, { agent, value });
    return value;
  }
  const snapshot = (context) => {
    const agent = currentAgent(context);
    return agent && object(context?.modelSelection) ? stepSnapshot(agent, context.modelSelection) : capture(agent);
  };
  try {
    add({
      name: 'rp_last_step_catalog',
      description: 'Inspect the current session RP module catalog, owner locks and revision without loading module bodies.',
      parameters: schema({}), output: jsonOutput,
      async execute(args, exec) {
        argumentsFor(args, []);
        return service.catalog(caller(service, exec));
      },
    });
    add({
      name: 'rp_last_step_read',
      description: 'Read selected RP modules in the current bound session and its current overlay.',
      parameters: schema({ entryIds: strings }, ['entryIds']), output: jsonOutput,
      async execute(args, exec) {
        argumentsFor(args, ['entryIds']);
        if (!Array.isArray(args.entryIds) || args.entryIds.some((id) => typeof id !== 'string' || !id.trim())) {
          throw new PresetError('INVALID_TOOL_ARGUMENTS', 'entryIds must contain module ids');
        }
        return service.read({ ...caller(service, exec), entryIds: args.entryIds });
      },
    });
    add({
      name: 'rp_last_step_patch',
      description: 'Apply permission-checked operations to this session overlay using the captured catalog revision. Source modules and owner policy remain immutable.',
      parameters: schema({ expectedRevision: { type: 'integer' }, operations: { type: 'array', items: { type: 'object' } } }, ['expectedRevision', 'operations']),
      output: jsonOutput,
      async execute(args, exec) {
        argumentsFor(args, ['expectedRevision', 'operations']);
        if (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 0) throw new PresetError('EXPECTED_REVISION_REQUIRED', 'A nonnegative expectedRevision is required');
        if (!Array.isArray(args.operations)) throw new PresetError('INVALID_TOOL_ARGUMENTS', 'operations must be an array');
        return service.patch({ ...caller(service, exec), expectedRevision: args.expectedRevision, operations: args.operations });
      },
    });
    add({
      name: 'rp_present',
      description: 'Submit isolated final prose as the last direct tool call in the assistant batch, after preceding simulation and tools; success ends the turn. In a GM-bound story use factReceiptId from the committed facts, including retry after a failure before writer inputs were frozen. Use rewriteOf only for an eligible frozen failure listed with canRetry. rewriteOf and regenerateOf require a sole direct call. regenerateOf is supplied only by an exact owner UI dispatch; ordinary model turns must not choose it.',
      parameters: {...schema({ packet: schema({
        playerAction: string, sceneInstruction: string, resolvedChanges: strings, visibleConsequences: strings,
        openHooks: strings, proseConstraints: strings, publicFactRefs: strings, variables: { type: 'object' },
      }, ['playerAction']),rewriteOf:{...string,description:'Eligible frozen failed presentation ID from catalog.presentations with canRetry; retries only its frozen writer inputs.'},factReceiptId:{...string,description:'Committed GM fact receipt ID. Normal GM-bound presentation mode and retry entry after failure before inputs were frozen; preserve settled facts.'},regenerateOf:{...string,description:'Owner UI dispatch only: the exact captured successful presentation ID. Ordinary model turns must not select this mode.'} }),oneOf:[{required:['packet']},{required:['rewriteOf']},{required:['factReceiptId']},{required:['regenerateOf']}]},
      output: {
        schema: { type: 'object', properties: { id: string, status: { type: 'string', enum: ['rendered', 'complete'] }, text: string, factReceiptId: string }, required: ['id', 'status', 'text'] },
        render: (_args, value) => [{ type: 'text', text: value.text }],
        presentationMeta: (_args, value) => ({ rpLastStep: { schemaVersion: 1, record: { ...value, status: 'complete' } } }),
      },
      async execute(args, exec) {
        argumentsFor(args, ['packet','rewriteOf','factReceiptId','regenerateOf']);
        const input = caller(service, exec);
        const contextKey = terminalContext(exec, input.sessionId, args.rewriteOf !== undefined || args.regenerateOf !== undefined);
        if(['packet','rewriteOf','factReceiptId','regenerateOf'].filter(key=>args[key]!==undefined).length!==1||['rewriteOf','factReceiptId','regenerateOf'].some(key=>args[key]!==undefined&&(typeof args[key]!=='string'||!args[key].trim())))throw new PresetError('INVALID_TOOL_ARGUMENTS','Provide exactly one presentation mode');
        const request=args.regenerateOf!==undefined?{regenerateOf:args.regenerateOf}:args.factReceiptId!==undefined?{factReceiptId:args.factReceiptId}:args.rewriteOf===undefined?{packet:normalizeDirectionPacket(args.packet)}:{rewriteOf:args.rewriteOf};
        const result = await service.present({ ...input, ...request, contextKey, callId: exec.callId });
        exec.signal.throwIfAborted();
        exec.concludeTurn();
        return result;
      },
    });

    sync();
    disposers.push(ctx.on('agent/created', ({ agent }) => sync(agent)));
    disposers.push(ctx.on('agent/disposed', ({ agent }) => { const record = scopes.get(agent); if (record) { release(record); scopes.delete(agent); } }));
    disposers.push(ctx.on('tools/change', () => sync()));

    // The host shares one detached model selection across admission, assembly,
    // and refreshContext. Each step keeps its own immutable binding snapshot.
    disposers.push(ctx.systemPrompt.tools((context) => {
      const agent = currentAgent(context);
      const value = snapshot(context);
      if (agent) service.admitContext?.(agent, value);
      return { schemas: [] };
    }));
    for (const entry of [
      { name: 'rp-last-step-binding', order: 300, text: (context) => snapshot(context).bindingMarker },
      { name: 'rp-last-step-workflow', order: 301, text: (context) => snapshot(context).enabled ? 'Resolve simulation and tool results before final presentation. Preserve player control and authoritative outcomes. Manage only the bound session overlay through rp_last_step_catalog/read/patch; owner locks and required modules are enforced. Finish with rp_present as the last direct tool call in the assistant batch. In a GM-bound story use the committed factReceiptId for normal presentation and retry after a failure before writer inputs were frozen. For a frozen failure, inspect catalog.presentations for canRetry and use rewriteOf only when eligible. rewriteOf and regenerateOf require a sole direct call. Preserve settled facts and do not rerun their tools. regenerateOf is reserved for the exact owner UI dispatch and must not be selected by ordinary model turns. Wait for success; do not echo the resulting prose.' : '' },
      { name: 'rp-last-step-agent', order: 302, text: (context) => snapshot(context).agentContext },
    ]) disposers.push(ctx.systemPrompt.context({ ...entry, required: true, interpolate: false }));
  } catch (error) {
    stopped = true;
    for (const record of scopes.values()) release(record);
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    for (const record of scopes.values()) release(record);
    scopes.clear();
    for (const cleanup of disposers.splice(0).reverse()) cleanup();
  };
  dispose.sync = sync;
  return dispose;
}
