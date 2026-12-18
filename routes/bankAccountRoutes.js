const express = require('express');
const router = express.Router();
const {
  getAll,
  getByGroup,
  create,
  updateAccount,
  updateStatus,
  deleteAccount,
  getStatement
} = require('../controllers/bankAccountController');
const { authenticate } = require('../middleware/auth');

// All routes require authentication
router.use(authenticate);

// Get all bank accounts for branch
router.get('/', getAll);

// Get all bank accounts across branches in a group
router.get('/group', getByGroup);

// Get bank account statement & breakdown
router.get('/:id/statement', getStatement);

// Create new bank account
router.post('/', create);

// Update bank account
router.put('/:id', updateAccount);

// Toggle bank account active/inactive status (distinct from soft delete)
router.put('/:id/status', updateStatus);
router.patch('/:id/status', updateStatus);

// Soft delete bank account
router.delete('/:id', deleteAccount);

module.exports = router;
