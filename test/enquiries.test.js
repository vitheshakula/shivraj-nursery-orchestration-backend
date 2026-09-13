const assert = require("node:assert/strict");
const test = require("node:test");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const { BadRequestException, ValidationPipe } = require("@nestjs/common");
const { EnquiryType, Role } = require("@prisma/client");
const { IS_PUBLIC_KEY } = require("../src/common/decorators/public.decorator.ts");
const { ROLES_KEY } = require("../src/modules/auth/decorators/roles.decorator.ts");
const {
  AdminEnquiriesController,
} = require("../src/modules/enquiries/admin-enquiries.controller.ts");
const {
  CreateEnquiryDto,
} = require("../src/modules/enquiries/dto/create-enquiry.dto.ts");
const {
  EnquiriesService,
} = require("../src/modules/enquiries/enquiries.service.ts");
const {
  PublicEnquiriesController,
} = require("../src/modules/enquiries/public-enquiries.controller.ts");

const validationPipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

async function validateCreate(payload) {
  return validationPipe.transform(payload, {
    type: "body",
    metatype: CreateEnquiryDto,
  });
}

class FakePrisma {
  constructor() {
    this.createCalls = [];
    this.enquiry = {
      create: async (args) => {
        this.createCalls.push(args);
        return {
          id: "enquiry-id",
          type: args.data.type,
          status: "NEW",
          createdAt: new Date("2026-09-13T00:00:00.000Z"),
        };
      },
    };
  }
}

const validContact = {
  type: EnquiryType.CONTACT,
  name: "  Asha Rao  ",
  email: "  ASHA@example.com  ",
  phone: "  +91 98765 43210  ",
  enquiryType: "  Gardening Services  ",
  subject: "  Garden consultation  ",
  message: "  Please contact me about garden maintenance.  ",
  website: "",
};

test("public enquiry endpoint is explicitly public while admin routes require admin or manager", () => {
  assert.equal(
    Reflect.getMetadata(IS_PUBLIC_KEY, PublicEnquiriesController),
    true,
  );
  assert.deepEqual(Reflect.getMetadata(ROLES_KEY, AdminEnquiriesController), [
    Role.ADMIN,
    Role.MANAGER,
  ]);
});

test("valid contact payload is trimmed before validation", async () => {
  const dto = await validateCreate(validContact);

  assert.equal(dto.name, "Asha Rao");
  assert.equal(dto.email, "ASHA@example.com");
  assert.equal(dto.phone, "+91 98765 43210");
  assert.equal(dto.subject, "Garden consultation");
  assert.equal(dto.message, "Please contact me about garden maintenance.");
});

test("invalid payload is rejected", async () => {
  await assert.rejects(
    validateCreate({ ...validContact, name: "  ", email: "not-an-email" }),
    BadRequestException,
  );
});

test("public payload cannot set internal status or assignment fields", async () => {
  await assert.rejects(
    validateCreate({
      ...validContact,
      status: "CLOSED",
      assignedToId: "00000000-0000-0000-0000-000000000000",
    }),
    BadRequestException,
  );
});

test("contact creation persists only contact allowlisted fields and returns a receipt", async () => {
  const prisma = new FakePrisma();
  const service = new EnquiriesService(prisma);
  const result = await service.create({
    ...(await validateCreate(validContact)),
    company: "Must not be stored",
    notes: "Must not be stored for contact enquiries",
    status: "CLOSED",
  });

  const [{ data, select }] = prisma.createCalls;
  assert.deepEqual(Object.keys(data).sort(), [
    "email",
    "enquiryType",
    "message",
    "name",
    "phone",
    "subject",
    "type",
  ]);
  assert.equal(data.name, "Asha Rao");
  assert.equal(data.email, "asha@example.com");
  assert.equal(data.company, undefined);
  assert.equal(data.status, undefined);
  assert.deepEqual(select, {
    id: true,
    type: true,
    status: true,
    createdAt: true,
  });
  assert.deepEqual(Object.keys(result).sort(), [
    "createdAt",
    "id",
    "status",
    "type",
  ]);
});

test("bulk creation maps fullName and persists only bulk allowlisted fields", async () => {
  const prisma = new FakePrisma();
  const service = new EnquiriesService(prisma);
  const dto = await validateCreate({
    type: EnquiryType.BULK_ORDER,
    fullName: "  Ravi Kumar  ",
    company: "  Green Projects  ",
    email: "RAVI@EXAMPLE.COM",
    phone: "+91 98765 43210",
    customerType: "Landscaper",
    requirement: "Need 500 native shrubs for a project.",
    approxQuantity: "500 plants",
    deliveryLocation: "Hyderabad",
    requiredDate: "",
    notes: "  Call before delivery.  ",
    website: "",
  });

  await service.create({ ...dto, subject: "Must not be stored" });

  const [{ data }] = prisma.createCalls;
  assert.equal(data.name, "Ravi Kumar");
  assert.equal(data.email, "ravi@example.com");
  assert.equal(data.company, "Green Projects");
  assert.equal(data.notes, "Call before delivery.");
  assert.equal(data.requiredDate, null);
  assert.equal(data.subject, undefined);
});

test("honeypot submissions are rejected without writing", async () => {
  const prisma = new FakePrisma();
  const service = new EnquiriesService(prisma);

  assert.throws(
    () => service.create({ ...validContact, website: "bot.example" }),
    BadRequestException,
  );
  assert.equal(prisma.createCalls.length, 0);
});
