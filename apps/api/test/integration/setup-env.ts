import 'dotenv/config';

// Points the process at the test database, before anything imports Prisma.
//
// This has to be a jest setupFiles entry rather than code in a spec, because
// PrismaService reads process.env.DATABASE_URL in its CONSTRUCTOR. By the time
// a test body runs, the client is already built and pointed wherever the
// variable happened to be.
//
// @nestjs/config and dotenv both decline to overwrite a variable that is
// already set, so assigning it here wins over the .env file rather than
// racing it.

const testUrl = process.env.TEST_DATABASE_URL;

if (!testUrl) {
  throw new Error(
    'TEST_DATABASE_URL is not set. Add it to apps/api/.env, pointing at a ' +
      'database whose name ends in _test, and apply migrations to it with:\n' +
      '  DATABASE_URL="$TEST_DATABASE_URL" pnpm prisma migrate deploy',
  );
}

// The guard that matters. These tests TRUNCATE tables between cases. Pointed
// at the development database — one typo in .env, one copy-pasted URL — the
// suite would destroy the catalog, the orders and the payment history, and it
// would do it on the first run, silently, before any assertion failed.
//
// So the name must end in _test. Refusing to run is always the right answer
// here: a skipped test costs minutes, and there is no undo for the other
// outcome.
const databaseName = (() => {
  try {
    // Strip any query string, then take the last path segment.
    return new URL(testUrl).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();

if (!databaseName.endsWith('_test')) {
  throw new Error(
    `Refusing to run: TEST_DATABASE_URL points at "${databaseName || '(unparseable)'}", ` +
      'which does not end in _test. These tests truncate tables and would ' +
      'destroy whatever they are pointed at.',
  );
}

process.env.DATABASE_URL = testUrl;

// Keep the app's own config validation out of the way. The test modules do not
// import AppModule, so its validate() never runs, but anything else reading
// NODE_ENV should see a test environment rather than inheriting a stray value.
process.env.NODE_ENV = 'test';

// Present only so nothing that reads it at construction time throws. No test
// talks to a real gateway — the stub provider is bound in its place — and a
// value that is obviously not a key is better than one that could be mistaken
// for a live secret.
process.env.PAYSTACK_SECRET_KEY ??= 'sk_test_stub_not_a_real_key';
process.env.JWT_SECRET ??= 'test-only-jwt-secret-at-least-32-characters-long';
