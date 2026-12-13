-- DropForeignKey
ALTER TABLE "collection_layout_rows" DROP CONSTRAINT "collection_layout_rows_vendorId_fkey";

-- AddForeignKey
ALTER TABLE "collection_layout_rows" ADD CONSTRAINT "collection_layout_rows_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
