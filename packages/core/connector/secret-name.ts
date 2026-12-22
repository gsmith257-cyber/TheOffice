// A secret's name in Key Vault, which allows only letters, digits and dashes, 127 at most: the scope, two dashes, then
// the reference, with each other character a dash. The scope is a connector's, the executor's own, or a business's, where
// the keeper writes its runner token. The executor reads under this name, and what the owner is asked to store names it.
export const secretName = (scope: string, ref: string): string => `${scope}--${ref}`.replace(/[^0-9A-Za-z-]/g, "-");
