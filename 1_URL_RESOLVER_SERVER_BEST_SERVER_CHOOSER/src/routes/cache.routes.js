const express = require('express');
const { refreshCache } = require('../controllers/cache.controller');

const router = express.Router();
router.post('/refresh', refreshCache);

module.exports = router;
