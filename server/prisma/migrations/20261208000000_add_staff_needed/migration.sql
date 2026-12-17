-- AlterTable
ALTER TABLE "CellValue" ADD COLUMN "staffNeeded" INTEGER;

-- AlterTable
ALTER TABLE "CellStaffAssignment" ADD COLUMN "selfAssigned" BOOLEAN NOT NULL DEFAULT false;
