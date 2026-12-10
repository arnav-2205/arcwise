import os
import json as j
import requests
from fastapi import FastAPI
from app.models import user
from app.services.billing import charge
from .models.user import User
from . import config

app = FastAPI()


@app.get("/users")
async def list_users():
    return [User(), charge(1), user, os.getcwd(), j.dumps({}), requests, config]
