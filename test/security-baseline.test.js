const assert = require("node:assert/strict");
const test = require("node:test");
const { ForbiddenException } = require("@nestjs/common");
const {
  RolesGuard,
} = require("../dist/modules/auth/guards/roles.guard.js");

function context(role) {
  return {
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({
      getRequest: () => ({ user: role ? { role } : undefined }),
    }),
  };
}

function guardWithMetadata(metadata) {
  return new RolesGuard({
    getAllAndOverride: (key) => metadata[key],
  });
}

test("public routes bypass role authorization", () => {
  const guard = guardWithMetadata({ isPublic: true });
  assert.equal(guard.canActivate(context()), true);
});

test("authenticated routes fail closed without an explicit role policy", () => {
  const guard = guardWithMetadata({ isPublic: false });
  assert.throws(() => guard.canActivate(context("ADMIN")), ForbiddenException);
});

test("explicit role policies allow only declared roles", () => {
  const guard = guardWithMetadata({
    isPublic: false,
    roles: ["ADMIN", "MANAGER"],
  });

  assert.equal(guard.canActivate(context("MANAGER")), true);
  assert.throws(() => guard.canActivate(context("STAFF")), ForbiddenException);
});
