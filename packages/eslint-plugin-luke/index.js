import auditMetadataObjectLiteral from './rules/audit-metadata-object-literal.js';
import noBareClientRandomUuid from './rules/no-bare-client-random-uuid.js';
import noBareZodPartial from './rules/no-bare-zod-partial.js';
import noDetachedJsdoc from './rules/no-detached-jsdoc.js';
import noDialogInputOutsideForm from './rules/no-dialog-input-outside-form.js';
import noEffectInStateUpdater from './rules/no-effect-in-state-updater.js';
import noImplicitZoneDate from './rules/no-implicit-zone-date.js';
import noRawQueryClient from './rules/no-raw-query-client.js';
import noRestrictedModuleReferences from './rules/no-restricted-module-references.js';
import noUncaughtMutateAsync from './rules/no-uncaught-mutate-async.js';
import noUncommentedAny from './rules/no-uncommented-any.js';
import noUndeclaredWorkspaceImport from './rules/no-undeclared-workspace-import.js';
import noUncommentedTailwindArbitrary from './rules/no-uncommented-tailwind-arbitrary.js';
import noUnguardedMutationClick from './rules/no-unguarded-mutation-click.js';
import noUnreachableDisabledTooltip from './rules/no-unreachable-disabled-tooltip.js';

export default {
  rules: {
    'audit-metadata-object-literal': auditMetadataObjectLiteral,
    'no-bare-client-random-uuid': noBareClientRandomUuid,
    'no-bare-zod-partial': noBareZodPartial,
    'no-detached-jsdoc': noDetachedJsdoc,
    'no-dialog-input-outside-form': noDialogInputOutsideForm,
    'no-effect-in-state-updater': noEffectInStateUpdater,
    'no-implicit-zone-date': noImplicitZoneDate,
    'no-raw-query-client': noRawQueryClient,
    'no-restricted-module-references': noRestrictedModuleReferences,
    'no-uncaught-mutate-async': noUncaughtMutateAsync,
    'no-uncommented-any': noUncommentedAny,
    'no-undeclared-workspace-import': noUndeclaredWorkspaceImport,
    'no-uncommented-tailwind-arbitrary': noUncommentedTailwindArbitrary,
    'no-unguarded-mutation-click': noUnguardedMutationClick,
    'no-unreachable-disabled-tooltip': noUnreachableDisabledTooltip,
  },
};
