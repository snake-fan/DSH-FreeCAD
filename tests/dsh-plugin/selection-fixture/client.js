window.__ModuleLoader__.load({ id: 'freecad-selection-fixture', factory(require) {
  const { useLayoutEffect } = require('react');
  return {
    inject: ['slots', 'sessions', 'conversation', 'inputTriggers'],
    apply(ctx) {
      ctx.inputTriggers.registerSource({ trigger: '@', name: 'selection-test-file', candidates: async () => [], onPick() {}, codec: { clipboardText: value => value, serialize: async value => value } });
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock', id: 'selection-test-api',
        inject: sessionId => ({ fixtureInput: ctx.conversation.input.for(ctx.sessions.scope(sessionId)) }),
      }, function Probe({ fixtureInput: input, inputActions }) {
        useLayoutEffect(() => {
          let release;
          const probe = {
            state: () => input.state.getSnapshot(),
            plain: text => inputActions.setDraft(text),
            quote: text => inputActions.insertQuote(text),
            insert: reference => {
              const span = inputActions.captureInsertion();
              return input.insertReference(reference, { ...span, start: span.end });
            },
            claim: (hold = false) => input.beginCommand({ name: 'selection-test', token: '/selection-test ', attachments: true,
              submit: async () => hold ? new Promise(resolve => { release = () => resolve({ kind: 'error', text: 'Isolated fixture does not submit messages.' }); }) : ({ kind: 'error', text: 'Isolated fixture does not submit messages.' }),
            }, { start: 0, end: 0, draftRev: input.state.getSnapshot().draftRev }),
            release: () => release?.(),
            releaseReady: () => Boolean(release),
            actions: inputActions,
          };
          window.__freecadSelectionTest = probe;
          return () => { if (window.__freecadSelectionTest === probe) delete window.__freecadSelectionTest; };
        }, [input, inputActions]);
        return null;
      }));
    },
  };
} });
