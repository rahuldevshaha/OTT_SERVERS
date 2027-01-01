const express = require('express');
const { getVideo } = require('../controllers/video.controller');
const router = express.Router();


router.post('/:videoId', getVideo);


module.exports = router;
