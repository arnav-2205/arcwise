import logging

logger = logging.getLogger(__name__)

def call(password, total_tokens):
    print("password reset sent")
    logger.info("tokens used: %d", total_tokens)
    logger.info("length %d", len(password))
