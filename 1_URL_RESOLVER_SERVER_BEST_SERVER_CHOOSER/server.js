require('dotenv').config();
const app = require('./src/app');
const { startAutomaticRefresh } = require('./config/sourceMapping');
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(` "URL RESOLVER" ===> Server Running on Port ${PORT}`);
    startAutomaticRefresh();
});
