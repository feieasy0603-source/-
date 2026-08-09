ALTER TABLE payment_transactions
  MODIFY COLUMN status ENUM('success','failed','refunded','manual_review') NOT NULL,
  ADD COLUMN refunded_amount DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER amount;
