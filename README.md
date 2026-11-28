Forked and updated for amazon.ca

Also used devtools to improve the script, doesn't refresh page anymore, checks the offers page in the background. 

# FREE Amazon Buy Bot — Open Source GPU/PS5/Xbox Bot

## Description

FREE Amazon Buy Bot is an Add to Cart and Auto Checkout Bot. This auto buying bot can search **multiple** item repeatedly on the item page using `AMAZON_PRODUCT_ID`. Once the desired item is available it can add to cart and checkout very fast. This auto purchasing Bot works on browsers so it can run in all Operating Systems. It can run for multiple items simultaneously. It can bypass Amazon Captcha.

"Running a bot can increase your success chances only ; but does not guarantee that you will successfully cart each time. If you do not agree, then please do not use this code."


### Dependencies

#### 1. Browser Dependencies

1. Install [Tampermonkey Extention](https://www.tampermonkey.net/)
2. Amazon Account 
3. Please allow [Pop-Ups](https://www.isc.upenn.edu/how-to/configuring-your-web-browser-allow-pop-windows) for ```https://www.amazon.com/``` in your browser

#### 2. Local Dependencies

1. Python 3.7+ in a Terminal. Please use [WSL2](https://docs.microsoft.com/en-us/windows/wsl/about) to run python. `gunicorn` does not run on powershell or cmd.

### Installing

#### 1. Browser Dependencies

* Go to tampermonkey dashboard from broswer extension and create a new script
* Delete all the contents and copy full code from [free-amazon-bot.js](https://raw.githubusercontent.com/kkapuria3/Amazon-Bot/main/free-amazon-bot.js)
* Save the script

#### 2. Local Dependencies
* Clone this repository to a folder you like with command `git clone https://github.com/kkapuria3/Best-Amazon-Bot.git`
* Navigate to location where you cloned this; using your favourite shell
* Run `pip install -r requirements.txt`

### Running Bot

1. From your terminal, inside the cloned location run `gunicorn capcha_server:app`. It will look like this.

<img src="resources/python_shell.gif">

2. Go to [`http://localhost:8000/`](http://localhost:8000/) on your browser. And your browser will look like:

<img src="resources/server_running.gif">

3. Now go to our TamperMonkey script and Add the 10 digit Amazon item code in `AMAZON_PRODUCT_ID` array and respective cut-off price in `CUTOFF_ARRAY`

<img src="resources/flags.gif">

4. You are all set. Now navigate to your item page and you should see the bot work. 

5. When you get captcha for first time you will get this prompt. You can click `Always Allow` or `Allow Once (might have to press everytime)` 

<img src="resources/allow_permissions.gif">

### Where to go from here / still not working ?

* Join our discord community [here](https://discord.gg/UcxcyxS5X8)
* Ask in #general-help channel if you have problems setting up. 
* Drops alerts on our [discord](https://discord.gg/UcxcyxS5X8) are forwarded from multiple third-party telegrams.

## Authors

* [Karan Kapuria](https://kkapuria3.github.io/)
* me

## License

This project is licensed under the MIT License - see the LICENSE.md file for details
