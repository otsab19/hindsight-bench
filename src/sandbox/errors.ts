/** A sandbox couldn't be prepared (a failed install, a missing dependency folder, no Docker). */
export class SetupError extends Error {
  override name = 'SetupError';
}
