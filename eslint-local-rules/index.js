/**
 * Local Oxlint JavaScript rules for Effect-TS best practices, from web's `eslint-local-rules/` (the
 * rules that fit a service and CLI; AGENTS.md beside it says which and what changed).
 *
 * These rules enforce the conventions documented in patterns/EFFECT_BEST_PRACTICES.md.
 */

import { noDisableValidation } from './no-disable-validation.js'
import { noCatchCause } from './no-catch-cause.js'
import { noSchemaFromSelf } from './no-schema-from-self.js'
import { noSchemaDecodeSync } from './no-schema-decode-sync.js'
import { preferOptionFromNullable } from './prefer-option-from-nullable.js'
import { noHttpTransportOutsideBoundary } from './no-http-transport-outside-boundary.js'
import { maxCommentWidth } from './max-comment-width.js'
import { docCommentAttached } from './doc-comment-attached.js'
import { maxStringWidth } from './max-string-width.js'
import { noExportedDataTaggedError } from './no-exported-data-tagged-error.js'
import { noTestThrowGuard } from './no-test-throw-guard.js'
import { noEffectRunInTest } from './no-effect-run-in-test.js'
import { effectNativeControlFlow } from './effect-native-control-flow.js'
import { noEffectPromiseImport } from './no-effect-promise-import.js'
import { noFixedWaitInTest } from './no-fixed-wait-in-test.js'

export const localRulesPlugin = {
  meta: {
    name: 'local',
    version: '1.0.0'
  },
  rules: {
    'no-disable-validation': noDisableValidation,
    'no-catch-cause': noCatchCause,
    'no-schema-from-self': noSchemaFromSelf,
    'no-schema-decode-sync': noSchemaDecodeSync,
    'no-http-transport-outside-boundary': noHttpTransportOutsideBoundary,
    'prefer-option-from-nullable': preferOptionFromNullable,
    'max-comment-width': maxCommentWidth,
    'doc-comment-attached': docCommentAttached,
    'max-string-width': maxStringWidth,
    'no-exported-data-tagged-error': noExportedDataTaggedError,
    'no-test-throw-guard': noTestThrowGuard,
    'no-effect-run-in-test': noEffectRunInTest,
    'effect-native-control-flow': effectNativeControlFlow,
    'no-effect-promise-import': noEffectPromiseImport,
    'no-fixed-wait-in-test': noFixedWaitInTest
  }
}

export default localRulesPlugin
